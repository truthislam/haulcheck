import { ARTICLES, searchHelp } from "../lib/help";
import { today } from "../lib/format";
import {
  ACCOUNTANT_EMAIL, ACCOUNTANT_USER_ID, DB, DISPATCHER_EMAIL, DISPATCHER_USER_ID,
  DRIVER_EMAIL, DRIVER_MEMBER, DRIVER_USER_ID, ORG, OWNER_MEMBER, PINGS, USER_EMAIL, USER_ID, loadTotal, uid,
} from "./seed";

type R = Record<string, any>;
type Err = { message: string; code?: string } | null;
type Res<T = any> = { data: T; error: Err; count?: number | null };

// ---- Table normalization, defaults & computed views ------------------------

const TABLE_DEFAULTS: Record<string, () => R> = {
  organizations: () => ({ timezone: "America/Indiana/Indianapolis", settings: {}, tax_set_aside_pct: 0.25 }),
  members: () => ({ role: "dispatcher", permission_overrides: {}, archived_at: null }),
  drivers: () => ({ employment_type: "company_driver", terminal: "Indianapolis", haul_scope: "otr", dispatch_blocked: false, block_reason: null, blocked_at: null, labels: [], cdl_endorsements: [], ytd_gross_opening_cents: 0, paid_outside_payroll: false, preferred_language: "en", archived_at: null }),
  assets: () => ({ status: "active", archived_at: null }),
  customers: () => ({ is_broker: true, is_factoring_company: false, ap_emails: [], check_call_emails: [], payment_terms_days: 30, archived_at: null }),
  carriers: () => ({ carrier_kind: "carrier", payment_terms_days: 30, quickpay_enabled: false, w9_on_file: false, onboarding_status: "active", equipment_types: [], archived_at: null }),
  locations: () => ({ geofence_m: 300 }),
  loads: () => ({ po_numbers: [], status: "draft", billing_status: "not_ready", income_source: "broker", rate_basis: "flat", linehaul_cents: 0, fuel_surcharge_cents: 0, hazmat: false, required_docs: ["rate_con"], check_call_emails: [], dispatch_mode: "fleet", carrier_rate_cents: 0, carrier_fsc_cents: 0, carrier_accessorial_cents: 0, carrier_pay_status: "unpaid", source: "manual" }),
  load_stops: () => ({ free_time_min: 120 }),
  load_drivers: () => ({ role: "primary", assigned_at: new Date().toISOString() }),
  load_templates: () => ({ income_source: "broker", rate_basis: "flat", linehaul_cents: 0, fuel_surcharge_cents: 0, repeat_rule: "none", repeat_days: [], stops: [], active: true }),
  customer_contacts: () => ({ is_primary: false, receive_invoices: true, receive_check_calls: false }),
  settlement_disputes: () => ({ status: "open" }),
  documents: () => ({ visible_to_driver: true, source: "upload" }),
  document_extractions: () => ({ kind: "rate_con", status: "queued", warnings: [], attempts: 0 }),
  charge_types: () => ({ driver_treatment: "passthrough", commissionable: true, sort_order: 100 }),
  load_charges: () => ({ quantity: 1 }),
  pay_profiles: () => ({ applies_to: "driver", is_default: false, archived_at: null }),
  pay_rules: () => ({ effective_from: today() }),
  recurring_items: () => ({ direction: "deduction", frequency: "weekly", balance_cents: 0, active: true }),
  pay_schedules: () => ({ is_default: false }),
  settlements: () => ({ status: "draft", gross_cents: 0, reimbursement_cents: 0, deduction_cents: 0, net_cents: 0 }),
  settlement_lines: () => ({ disputed: false }),
  expenses: () => ({ category: "other", driver_paid: false, charge_to_driver: false }),
  fuel_purchases: () => ({ reefer_gallons: 0, def_gallons: 0, discount_cents: 0, source: "manual" }),
  load_state_miles: () => ({ loaded: true }),
  invoices: () => ({ status: "draft", subtotal_cents: 0, tax_cents: 0, total_cents: 0, paid_cents: 0, sent_to: [], reminders_paused: false, reminder_count: 0 }),
  invoice_lines: () => ({ quantity: 1 }),
  payments_received: () => ({ fee_cents: 0, reserve_cents: 0, net_cents: 0 }),
  messages: () => ({ kind: "chat", require_ack: false, acknowledged_at: null }),
  load_board_searches: () => ({ origin_state: null, dest_state: null, equipment_type: null, min_rate_cents: null, max_deadhead_miles: null }),
  recurring_expenses: () => ({ category: "other", remind_days: 3, active: true }),
  work_orders: () => ({ status: "open", labor_cents: 0, parts_cents: 0, other_cents: 0, total_cents: 0, schedule_ids: [] }),
};

function tableRows(name: string): R[] {
  if (name === "money_ledger") return computeMoneyLedger();
  if (name === "ifta_quarterly") return computeIftaQuarterly();
  if (name === "load_profit") return computeLoadProfit();
  if (name === "location_pings") return PINGS;
  return (DB[name] ??= []);
}

function syncDerived(table: string, row: R) {
  if (table === "invoices") {
    row.total_cents = Number(row.subtotal_cents ?? 0) + Number(row.tax_cents ?? 0);
  } else if (table === "settlements") {
    row.net_cents = Number(row.gross_cents ?? 0) + Number(row.reimbursement_cents ?? 0) - Number(row.deduction_cents ?? 0);
  } else if (table === "payments_received") {
    row.net_cents = Number(row.gross_cents ?? 0) - Number(row.fee_cents ?? 0) - Number(row.reserve_cents ?? 0);
  } else if (table === "work_orders") {
    row.total_cents = Number(row.labor_cents ?? 0) + Number(row.parts_cents ?? 0) + Number(row.other_cents ?? 0);
  }
}

function insertRow(table: string, data: R): R {
  const def = TABLE_DEFAULTS[table]?.() ?? {};
  const row: R = {
    id: data.id ?? uid(),
    created_at: data.created_at ?? new Date().toISOString(),
    ...def,
    ...structuredClone(data),
  };
  if (table === "loads" && !row.updated_at) row.updated_at = row.created_at;
  syncDerived(table, row);
  tableRows(table).push(row);
  return row;
}

// ---- Auth state ------------------------------------------------------------

type AuthEvent = "INITIAL_SESSION" | "SIGNED_IN" | "SIGNED_OUT";
type AuthCb = (event: AuthEvent, session: R | null) => void;
const listeners = new Set<AuthCb>();

function readPortalSession(): R | null {
  try {
    const raw = localStorage.getItem("haulcheck.session");
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export type DemoRole = "owner" | "dispatcher" | "accountant" | "driver";

const DEMO_DEFAULT_PERMS: Record<string, Record<string, boolean>> = {
  owner: {
    view_loads: true, edit_loads: true, dispatch: true, view_customers: true, view_carriers: true,
    view_fleet: true, view_drivers: true, manage_compliance: true, manage_messages: true,
    manage_tracking: true, view_reports: true, view_own_commission: true, view_money: true,
    manage_billing: true, manage_settlements: true, manage_expenses: true, manage_team: true,
    manage_settings: true, manage_plan_billing: true,
  },
  admin: {
    view_loads: true, edit_loads: true, dispatch: true, view_customers: true, view_carriers: true,
    view_fleet: true, view_drivers: true, manage_compliance: true, manage_messages: true,
    manage_tracking: true, view_reports: true, view_own_commission: true, view_money: true,
    manage_billing: true, manage_settlements: true, manage_expenses: true, manage_team: true,
    manage_settings: true, manage_plan_billing: false,
  },
  dispatcher: {
    view_loads: true, edit_loads: true, dispatch: true, view_customers: true, view_carriers: true,
    view_fleet: true, view_drivers: true, manage_compliance: true, manage_messages: true,
    manage_tracking: true, view_reports: true, view_own_commission: true, view_money: false,
    manage_billing: false, manage_settlements: false, manage_expenses: false, manage_team: false,
    manage_settings: false, manage_plan_billing: false,
  },
  accountant: {
    view_loads: true, edit_loads: false, dispatch: false, view_customers: true, view_carriers: true,
    view_fleet: true, view_drivers: true, manage_compliance: true, manage_messages: true,
    manage_tracking: false, view_reports: true, view_own_commission: true, view_money: true,
    manage_billing: true, manage_settlements: true, manage_expenses: true, manage_team: false,
    manage_settings: false, manage_plan_billing: false,
  },
  maintenance: {
    view_loads: false, edit_loads: false, dispatch: false, view_customers: false, view_carriers: false,
    view_fleet: true, view_drivers: false, manage_compliance: true, manage_messages: false,
    manage_tracking: false, view_reports: false, view_own_commission: false, view_money: false,
    manage_billing: false, manage_settlements: false, manage_expenses: true, manage_team: false,
    manage_settings: false, manage_plan_billing: false,
  },
  driver: {},
};

function demoMemberPerms(m: R | undefined): Record<string, boolean> {
  if (!m) return {};
  if (m.role === "owner") return { ...DEMO_DEFAULT_PERMS.owner };
  return { ...(DEMO_DEFAULT_PERMS[m.role] ?? {}), ...(m.permission_overrides ?? {}) };
}

function demoHasPerm(orgId: string, perm: string): boolean {
  const m = currentMember(orgId);
  return !!demoMemberPerms(m)[perm];
}

function demoOrgFactoringPct(orgId: string): number {
  const o = tableRows("organizations").find((x) => x.id === orgId);
  return Number(o?.settings?.factoring?.fee_pct ?? 0) || 0;
}

function validateDispatchWrite(table: string, row: R) {
  if (table === "load_drivers" && !row.rejected_at) {
    const d = tableRows("drivers").find((x) => x.id === row.driver_id);
    if (d?.archived_at) throw new Error(`driver ${d.first_name} ${d.last_name ?? ""} is archived`);
    if (d?.dispatch_blocked) {
      throw new Error(`driver ${d.first_name} ${d.last_name ?? ""} is blocked from dispatch (${d.block_reason || "blocked"})`);
    }
    if (row.truck_id) {
      const a = tableRows("assets").find((x) => x.id === row.truck_id);
      if (a?.status === "out_of_service") throw new Error(`truck ${a.unit_number} is out of service`);
    }
  }
  if (table === "loads" && row.truck_id) {
    const a = tableRows("assets").find((x) => x.id === row.truck_id);
    if (a?.status === "out_of_service") throw new Error(`truck ${a.unit_number} is out of service`);
  }
}

function initialRole(): DemoRole | null {
  try {
    if (localStorage.getItem("haulcheck.demo_signed_out") === "1") return null;
    const p = new URLSearchParams(location.search);
    const rq = p.get("role");
    if (rq === "driver" || p.get("driver") === "1") return "driver";
    if (rq === "dispatcher") return "dispatcher";
    if (rq === "accountant") return "accountant";
    if (rq === "owner" || rq === "manager") return "owner";
    const s = readPortalSession();
    if (s?.role === "driver" || s?.role === "dispatcher" || s?.role === "accountant") return s.role;
  } catch { /* ignore */ }
  return "owner";
}

let activeRole: DemoRole | null = initialRole();

const ROLE_CREDS: Record<DemoRole, { id: string; email: string; name: string }> = {
  owner: { id: USER_ID, email: USER_EMAIL, name: "Adam Miller" },
  dispatcher: { id: DISPATCHER_USER_ID, email: DISPATCHER_EMAIL, name: "Rachel Moore" },
  accountant: { id: ACCOUNTANT_USER_ID, email: ACCOUNTANT_EMAIL, name: "Maya Chen" },
  driver: { id: DRIVER_USER_ID, email: DRIVER_EMAIL, name: "Jake Thompson" },
};

function makeSession(role: DemoRole | null): R | null {
  if (!role) return null;
  const c = ROLE_CREDS[role] ?? ROLE_CREDS.owner;
  return { access_token: "demo-token-" + role, token_type: "bearer", user: { id: c.id, email: c.email, user_metadata: { role } } };
}

function currentMember(orgId = ORG): R | undefined {
  const uidCur = activeRole ? ROLE_CREDS[activeRole]?.id : null;
  return uidCur ? tableRows("members").find((m) => m.org_id === orgId && m.user_id === uidCur && !m.archived_at) : undefined;
}

function currentDriverId(): string | null {
  const m = currentMember();
  if (!m) return null;
  return tableRows("drivers").find((d) => d.member_id === m.id && !d.archived_at)?.id ?? null;
}

function emitAuth(ev: AuthEvent) {
  const s = makeSession(activeRole);
  for (const cb of listeners) {
    try { cb(ev, s); } catch { /* ignore */ }
  }
}

export function switchDemoRole(role: DemoRole) {
  activeRole = role;
  const c = ROLE_CREDS[role] ?? ROLE_CREDS.owner;
  try {
    localStorage.removeItem("haulcheck.demo_signed_out");
    localStorage.setItem("haulcheck.session", JSON.stringify({
      email: c.email,
      role,
      name: c.name,
      at: Date.now(),
    }));
  } catch { /* ignore */ }
  emitAuth("SIGNED_IN");
}

// ---- Query builder & relation projection -----------------------------------

const MANY_TO_ONE: Record<string, Record<string, [string, string]>> = {
  members: { organizations: ["organizations", "org_id"] },
  loads: { customers: ["customers", "customer_id"], carriers: ["carriers", "carrier_id"] },
  load_drivers: { drivers: ["drivers", "driver_id"], loads: ["loads", "load_id"] },
  load_charges: { charge_types: ["charge_types", "charge_type_id"] },
  invoices: { customers: ["customers", "customer_id"], invoices_customer_id_fkey: ["customers", "customer_id"] },
  payment_applications: { payments_received: ["payments_received", "payment_id"] },
  document_extractions: { documents: ["documents", "document_id"] },
  settlements: {
    drivers: ["drivers", "driver_id"],
    members: ["members", "member_id"],
    settlements_member_id_fkey: ["members", "member_id"],
  },
  settlement_lines: { loads: ["loads", "load_id"] },
  settlement_disputes: { settlement_lines: ["settlement_lines", "settlement_line_id"], settlements: ["settlements", "settlement_id"], drivers: ["drivers", "driver_id"] },
  portal_links: { customers: ["customers", "customer_id"] },
  customer_contacts: { customers: ["customers", "customer_id"] },
  load_templates: { customers: ["customers", "customer_id"] },
};

const ONE_TO_MANY: Record<string, Record<string, [string, string, string?]>> = {
  loads: { load_stops: ["load_stops", "load_id", "seq"], load_drivers: ["load_drivers", "load_id", "assigned_at"] },
  pay_profiles: { pay_rules: ["pay_rules", "pay_profile_id", "kind"] },
};

function splitTop(str: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const part = str.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function projectRow(table: string, row: R, spec: string): R {
  const parts = splitTop(spec || "*");
  const out: R = {};
  for (const part of parts) {
    if (part === "*") {
      Object.assign(out, structuredClone(row));
      continue;
    }
    const open = part.indexOf("(");
    // PostgREST alias: "alias:column" or "alias:relation(...)".
    const colon = part.indexOf(":");
    const alias = colon !== -1 && (open === -1 || colon < open) ? part.slice(0, colon).trim() : null;
    const body = alias ? part.slice(colon + 1).trim() : part;
    if (open === -1) {
      out[alias ?? body] = structuredClone(row[body] ?? null);
      continue;
    }
    const bOpen = body.indexOf("(");
    const head = body.slice(0, bOpen).trim();
    const inner = body.slice(bOpen + 1, body.lastIndexOf(")")).trim();
    const [rel, fkHint] = head.split("!");
    const relName = rel;
    const key = alias ?? rel;
    const m2o = MANY_TO_ONE[table]?.[fkHint ?? relName] ?? MANY_TO_ONE[table]?.[relName];
    if (m2o) {
      const [targetTable, fkCol] = m2o;
      const target = row[fkCol] ? tableRows(targetTable).find((r) => r.id === row[fkCol]) : null;
      out[key] = target ? projectRow(targetTable, target, inner) : null;
      continue;
    }
    const o2m = ONE_TO_MANY[table]?.[relName];
    if (o2m) {
      const [childTable, fkCol, sortCol] = o2m;
      const kids = tableRows(childTable).filter((r) => r[fkCol] === row.id);
      if (sortCol) kids.sort((a, b) => compareVals(a[sortCol], b[sortCol]));
      out[key] = kids.map((k) => projectRow(childTable, k, inner));
      continue;
    }
    out[key] = null;
  }
  return out;
}

function compareVals(a: unknown, b: unknown): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

function parseList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  const s = String(v ?? "").trim();
  const inner = s.startsWith("(") && s.endsWith(")") ? s.slice(1, -1) : s;
  return inner ? inner.split(",").map((x) => x.trim().replace(/^"(.*)"$/, "$1")) : [];
}

function matchOp(val: unknown, op: string, target: unknown): boolean {
  switch (op) {
    case "eq": return val === target;
    case "neq": return val !== target;
    case "is": return (val ?? null) === target;
    case "in": return parseList(target).includes(val);
    case "gte": return val != null && compareVals(val, target) >= 0;
    case "lte": return val != null && compareVals(val, target) <= 0;
    case "gt": return val != null && compareVals(val, target) > 0;
    case "lt": return val != null && compareVals(val, target) < 0;
    default: return true;
  }
}

function matchOrExpr(row: R, expr: string): boolean {
  return splitTop(expr).some((clause) => {
    const m = /^([^.]+)\.(is|eq|neq|gte|lte|gt|lt|in)\.([\s\S]*)$/.exec(clause.trim());
    if (!m) return false;
    const [, col, op, raw] = m;
    const target = raw === "null" ? null : raw === "true" ? true : raw === "false" ? false : raw;
    return matchOp(row[col], op, target);
  });
}

const MONEY_RLS_TABLES = new Set([
  "charge_types", "pay_profiles", "pay_rules", "recurring_items", "pay_schedules",
  "settlements", "settlement_lines", "invoices", "invoice_lines",
  "payments_received", "payment_applications", "recurring_expenses", "load_charges",
]);

class DemoQuery implements PromiseLike<Res> {
  private mode: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  private selSpec = "*";
  private countMode = false;
  private headOnly = false;
  private payload: any = null;
  private upsertOpts: { onConflict?: string } = {};
  private returnAfterMutate = false;
  private preds: ((r: R) => boolean)[] = [];
  private orders: { col: string; asc: boolean }[] = [];
  private maxRows: number | null = null;
  private card: "many" | "single" | "maybeSingle" = "many";

  constructor(private table: string) {}

  select(cols = "*", opts?: { count?: string; head?: boolean }) {
    if (this.mode === "select") this.selSpec = cols;
    else { this.selSpec = cols; this.returnAfterMutate = true; }
    if (opts?.count) this.countMode = true;
    if (opts?.head) this.headOnly = true;
    return this;
  }
  insert(rows: R | R[]) { this.mode = "insert"; this.payload = rows; return this; }
  upsert(rows: R | R[], opts: { onConflict?: string } = {}) { this.mode = "upsert"; this.payload = rows; this.upsertOpts = opts; return this; }
  update(patch: R) { this.mode = "update"; this.payload = patch; return this; }
  delete() { this.mode = "delete"; return this; }

  eq(col: string, v: unknown) { this.preds.push((r) => r[col] === v); return this; }
  neq(col: string, v: unknown) { this.preds.push((r) => r[col] !== v); return this; }
  is(col: string, v: unknown) { this.preds.push((r) => (r[col] ?? null) === v); return this; }
  in(col: string, v: unknown[]) { this.preds.push((r) => v.includes(r[col])); return this; }
  ilike(col: string, pat: string) { const s = pat.replace(/%/g, "").toLowerCase(); this.preds.push((r) => String(r[col] ?? "").toLowerCase().includes(s)); return this; }
  contains(col: string, v: unknown[]) { this.preds.push((r) => Array.isArray(r[col]) && v.every((x) => r[col].includes(x))); return this; }
  gte(col: string, v: unknown) { this.preds.push((r) => r[col] != null && compareVals(r[col], v) >= 0); return this; }
  lte(col: string, v: unknown) { this.preds.push((r) => r[col] != null && compareVals(r[col], v) <= 0); return this; }
  gt(col: string, v: unknown) { this.preds.push((r) => r[col] != null && compareVals(r[col], v) > 0); return this; }
  lt(col: string, v: unknown) { this.preds.push((r) => r[col] != null && compareVals(r[col], v) < 0); return this; }
  not(col: string, op: string, v: unknown) { this.preds.push((r) => !matchOp(r[col], op, v)); return this; }
  or(expr: string) { this.preds.push((r) => matchOrExpr(r, expr)); return this; }
  order(col: string, opts?: { ascending?: boolean }) { this.orders.push({ col, asc: opts?.ascending !== false }); return this; }
  limit(n: number) { this.maxRows = n; return this; }
  single() { this.card = "single"; return this; }
  maybeSingle() { this.card = "maybeSingle"; return this; }

  private exec(): Res {
    try {
      if (this.table === "org_integrations" || this.table === "subscriptions") {
        throw new Error(`permission denied for table ${this.table}`);
      }
      let affected: R[] = [];
      if (this.mode === "insert") {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        for (const item of items) validateDispatchWrite(this.table, item);
        affected = items.map((item) => insertRow(this.table, item));
      } else if (this.mode === "upsert") {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        for (const item of items) validateDispatchWrite(this.table, item);
        const conflictCols = (this.upsertOpts.onConflict || "id").split(",").map((s) => s.trim());
        const rows = tableRows(this.table);
        affected = items.map((item) => {
          const hit = rows.find((r) => conflictCols.every((c) => r[c] === item[c]));
          if (hit) { Object.assign(hit, structuredClone(item)); syncDerived(this.table, hit); return hit; }
          return insertRow(this.table, item);
        });
      } else {
        let rows = tableRows(this.table);
        if (this.mode === "select" && MONEY_RLS_TABLES.has(this.table) && !demoHasPerm(ORG, "view_money")) {
          const drvId = currentDriverId();
          if (drvId && (this.table === "settlements" || this.table === "settlement_lines")) {
            rows = rows.filter((r) => this.table === "settlements" ? (r.driver_id === drvId && ["approved", "paid"].includes(r.status)) : false);
          } else {
            rows = [];
          }
        }
        const matched = rows.filter((r) => this.preds.every((p) => p(r)));
        if (this.mode === "select") {
          affected = [...matched];
          if (this.orders.length) {
            affected.sort((a, b) => {
              for (const o of this.orders) {
                const c = compareVals(a[o.col], b[o.col]);
                if (c !== 0) return o.asc ? c : -c;
              }
              return 0;
            });
          }
          if (this.maxRows != null) affected = affected.slice(0, this.maxRows);
        } else if (this.mode === "update") {
          for (const r of matched) {
            validateDispatchWrite(this.table, { ...r, ...this.payload });
            Object.assign(r, structuredClone(this.payload));
            syncDerived(this.table, r);
          }
          affected = matched;
        } else if (this.mode === "delete") {
          DB[this.table] = rows.filter((r) => !matched.includes(r));
          affected = matched;
        }
      }

      if (this.mode !== "select" && !this.returnAfterMutate) {
        return { data: null, error: null };
      }
      if (this.headOnly) {
        return { data: null, error: null, count: affected.length };
      }

      const projected = affected.map((r) => projectRow(this.table, r, this.selSpec));
      if (this.card === "single") {
        if (projected.length !== 1) return { data: null, error: { message: projected.length ? "Multiple rows returned" : "Row not found", code: "PGRST116" } };
        return { data: projected[0], error: null };
      }
      if (this.card === "maybeSingle") {
        return { data: projected[0] ?? null, error: null };
      }
      return { data: projected, error: null, ...(this.countMode ? { count: projected.length } : {}) };
    } catch (e) {
      return { data: null, error: { message: (e as Error).message } };
    }
  }

  then<TResult1 = Res, TResult2 = never>(
    onfulfilled?: ((value: Res) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.exec()).then(onfulfilled, onrejected);
  }
}

// ---- Computed SQL view & helper implementations ----------------------------

function localDayOfTs(isoStr: string | null | undefined): string {
  if (!isoStr) return today();
  const s = String(isoStr);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return today();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDaysStr(s: string, n: number): string {
  const d = new Date(s + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function quarterRange(qDate: string): [string, string] {
  const d = new Date(qDate + "T00:00:00Z");
  const m = Math.floor(d.getUTCMonth() / 3) * 3;
  const start = new Date(Date.UTC(d.getUTCFullYear(), m, 1)).toISOString().slice(0, 10);
  const end = new Date(Date.UTC(d.getUTCFullYear(), m + 3, 0)).toISOString().slice(0, 10);
  return [start, end];
}

function loadRevenueCents(l: R): number {
  return loadTotal(l);
}

// Mirrors the load_profit view in db/operations.sql.
function computeLoadProfit(): R[] {
  const setts = new Map((DB.settlements ?? []).map((s) => [s.id, s]));
  const orgs = new Map(tableRows("organizations").map((o) => [o.id, o]));
  return (DB.loads ?? []).map((l) => {
    const rev = loadTotal(l);
    const driverPay = (DB.settlement_lines ?? [])
      .filter((sl) => sl.load_id === l.id && sl.direction === "earning" && setts.get(sl.settlement_id)?.status !== "void")
      .reduce((a, sl) => a + Number(sl.amount_cents ?? 0), 0);
    const exp = (DB.expenses ?? []).filter((e) => e.load_id === l.id).reduce((a, e) => a + Number(e.amount_cents ?? 0), 0);
    const carrier = l.dispatch_mode === "brokered"
      ? Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0) : 0;
    const feePct = Number((orgs.get(l.org_id)?.settings as R | undefined)?.factoring?.fee_pct ?? 0) || 0;
    const fee = Math.round(rev * feePct);
    return {
      org_id: l.org_id, load_id: l.id, load_number: l.load_number,
      revenue_cents: rev, driver_pay_cents: driverPay, expense_cents: exp,
      total_miles: Number(l.loaded_miles ?? 0) + Number(l.empty_miles ?? 0),
      carrier_pay_cents: carrier, margin_cents: rev - driverPay - exp - carrier - fee,
      dispatch_mode: l.dispatch_mode, factoring_fee_cents: fee,
    };
  });
}

function computeMoneyLedger(): R[] {
  const out: R[] = [];
  const linkedExpenseIds = new Set(tableRows("fuel_purchases").map((f) => f.expense_id).filter(Boolean));
  for (const l of tableRows("loads")) {
    if (["draft", "cancelled"].includes(l.status)) continue;
    out.push({
      org_id: l.org_id,
      day: l.earned_on || localDayOfTs(l.created_at),
      direction: "in",
      category: l.income_source || "broker",
      amount_cents: loadRevenueCents(l),
      truck_id: l.truck_id ?? null,
      load_id: l.id,
      source: "load",
      source_id: l.id,
    });
  }
  for (const e of tableRows("expenses")) {
    if (linkedExpenseIds.has(e.id)) continue;
    out.push({
      org_id: e.org_id,
      day: e.spent_on,
      direction: "out",
      category: e.category || "other",
      amount_cents: Number(e.amount_cents),
      truck_id: e.asset_id ?? null,
      load_id: e.load_id ?? null,
      source: "expense",
      source_id: e.id,
    });
  }
  for (const f of tableRows("fuel_purchases")) {
    out.push({
      org_id: f.org_id,
      day: localDayOfTs(f.purchased_at),
      direction: "out",
      category: "fuel",
      amount_cents: Number(f.total_cents ?? 0) - Number(f.discount_cents ?? 0),
      truck_id: f.truck_id ?? null,
      load_id: f.load_id ?? null,
      source: "fuel",
      source_id: f.id,
    });
  }
  for (const s of tableRows("settlements")) {
    if (s.status === "void") continue;
    const pay = Number(s.gross_cents ?? 0) - Number(s.deduction_cents ?? 0);
    if (!pay) continue;
    out.push({
      org_id: s.org_id,
      day: s.period_end,
      direction: "out",
      category: "driver_pay",
      amount_cents: pay,
      truck_id: null,
      load_id: null,
      source: "settlement",
      source_id: s.id,
    });
  }
  for (const l of tableRows("loads")) {
    if (l.dispatch_mode !== "brokered" || ["draft", "cancelled"].includes(l.status)) continue;
    const carPay = Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0);
    if (carPay <= 0) continue;
    out.push({
      org_id: l.org_id,
      day: l.earned_on || localDayOfTs(l.created_at),
      direction: "out",
      category: "carrier_pay",
      amount_cents: carPay,
      truck_id: null,
      load_id: l.id,
      source: "carrier_pay",
      source_id: l.id,
    });
  }
  return out;
}

function computeIftaQuarterly(): R[] {
  const map = new Map<string, R>();
  const keyOf = (o: string, t: string, q: string, st: string) => `${o}|${t}|${q}|${st}`;
  for (const m of tableRows("load_state_miles")) {
    if (!m.traveled_on) continue;
    const [q] = quarterRange(m.traveled_on);
    const st = String(m.state || "").toUpperCase();
    const k = keyOf(m.org_id, m.truck_id, q, st);
    const cur = map.get(k) ?? { org_id: m.org_id, truck_id: m.truck_id, quarter: q, state: st, miles: 0, gallons: 0 };
    cur.miles += Number(m.miles ?? 0);
    map.set(k, cur);
  }
  for (const f of tableRows("fuel_purchases")) {
    const [q] = quarterRange(localDayOfTs(f.purchased_at));
    const st = String(f.state || "").toUpperCase();
    const k = keyOf(f.org_id, f.truck_id, q, st);
    const cur = map.get(k) ?? { org_id: f.org_id, truck_id: f.truck_id, quarter: q, state: st, miles: 0, gallons: 0 };
    cur.gallons += Number(f.gallons ?? 0);
    map.set(k, cur);
  }
  return [...map.values()];
}

function deliveredOn(loadId: string): string {
  const l = tableRows("loads").find((x) => x.id === loadId);
  if (l?.earned_on) return l.earned_on;
  const stops = tableRows("load_stops").filter((s) => s.load_id === loadId);
  const del = stops.filter((s) => s.type === "delivery").sort((a, b) => b.seq - a.seq)[0] ?? stops[stops.length - 1];
  const d = del?.departed_at ?? del?.arrived_at ?? del?.appt_start ?? l?.created_at;
  return localDayOfTs(d);
}

function nextNumber(orgId: string, name: string, fallbackPrefix: string): string {
  const counters = tableRows("org_counters");
  let c = counters.find((x) => x.org_id === orgId && x.name === name);
  if (!c) { c = { org_id: orgId, name, value: 1000 }; counters.push(c); }
  c.value += 1;
  const org = tableRows("organizations").find((o) => o.id === orgId);
  const prefix = org?.settings?.numbering?.[name]?.prefix || fallbackPrefix;
  return `${prefix}${c.value}`;
}

function recalcSettlement(settlementId: string) {
  const s = tableRows("settlements").find((x) => x.id === settlementId);
  if (!s) return;
  const lines = tableRows("settlement_lines").filter((x) => x.settlement_id === settlementId);
  s.gross_cents = lines.filter((x) => x.direction === "earning").reduce((a, b) => a + Number(b.amount_cents ?? 0), 0);
  s.reimbursement_cents = lines.filter((x) => x.direction === "reimbursement").reduce((a, b) => a + Number(b.amount_cents ?? 0), 0);
  s.deduction_cents = lines.filter((x) => x.direction === "deduction").reduce((a, b) => a + Number(b.amount_cents ?? 0), 0);
  syncDerived("settlements", s);
}

function settleInvoice(invId: string) {
  const inv = tableRows("invoices").find((x) => x.id === invId);
  if (!inv || inv.status === "void") return;
  const apps = tableRows("payment_applications").filter((a) => a.invoice_id === invId);
  const paid = apps.reduce((s, a) => s + Number(a.amount_cents ?? 0), 0);
  const short = apps.some((a) => !!a.short_pay_reason);
  inv.paid_cents = paid;
  inv.status = (paid >= inv.total_cents || short) ? "paid" : paid > 0 ? "partially_paid" : (["partially_paid", "paid"].includes(inv.status) ? "sent" : inv.status);
  const loadIds = new Set(tableRows("invoice_lines").filter((l) => l.invoice_id === invId && l.load_id).map((l) => l.load_id));
  for (const l of tableRows("loads")) {
    if (!loadIds.has(l.id)) continue;
    l.billing_status = paid >= inv.total_cents ? "paid" : short ? "short_paid" : inv.factored_with_id ? "factored" : "invoiced";
  }
}

function dayDiff(fromDay: string, toDay: string): number {
  return Math.round((new Date(toDay + "T00:00:00Z").getTime() - new Date(fromDay + "T00:00:00Z").getTime()) / 864e5);
}

function formatUsdPlain(cents: number): string {
  return "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---- Individual domain RPC helpers ----------------------------------------

function rpcMoneySummary(p: R) {
  const { p_org, p_from, p_to } = p;
  const ledger = computeMoneyLedger().filter((r) => r.org_id === p_org && r.day >= p_from && r.day <= p_to);
  const money_in_cents = ledger.filter((r) => r.direction === "in").reduce((a, b) => a + b.amount_cents, 0);
  const money_out_cents = ledger.filter((r) => r.direction === "out").reduce((a, b) => a + b.amount_cents, 0);
  const profit_cents = money_in_cents - money_out_cents;
  const matchedLoads = tableRows("loads").filter((l) => l.org_id === p_org && !["draft", "cancelled"].includes(l.status) && (l.earned_on || localDayOfTs(l.created_at)) >= p_from && (l.earned_on || localDayOfTs(l.created_at)) <= p_to);
  const miles = matchedLoads.reduce((a, l) => a + Number(l.loaded_miles ?? 0) + Number(l.empty_miles ?? 0), 0);
  const loads = matchedLoads.length;

  const catMap = new Map<string, { direction: string; category: string; amount_cents: number }>();
  const dayMap = new Map<string, { day: string; in_cents: number; out_cents: number }>();
  for (const r of ledger) {
    const ck = `${r.direction}|${r.category}`;
    const c = catMap.get(ck) ?? { direction: r.direction, category: r.category, amount_cents: 0 };
    c.amount_cents += r.amount_cents;
    catMap.set(ck, c);

    const d = dayMap.get(r.day) ?? { day: r.day, in_cents: 0, out_cents: 0 };
    if (r.direction === "in") d.in_cents += r.amount_cents; else d.out_cents += r.amount_cents;
    dayMap.set(r.day, d);
  }
  const org = tableRows("organizations").find((o) => o.id === p_org);
  const pct = Number(org?.tax_set_aside_pct ?? 0.25);

  return {
    from: p_from,
    to: p_to,
    money_in_cents,
    money_out_cents,
    profit_cents,
    miles,
    loads,
    cost_per_mile_cents: miles > 0 ? Math.round((money_out_cents / miles) * 10) / 10 : null,
    income_per_mile_cents: miles > 0 ? Math.round((money_in_cents / miles) * 10) / 10 : null,
    profit_per_load_cents: loads > 0 ? Math.round(profit_cents / loads) : null,
    tax_set_aside_pct: pct,
    tax_set_aside_cents: Math.round(Math.max(profit_cents, 0) * pct),
    by_category: [...catMap.values()].sort((a, b) => a.direction.localeCompare(b.direction) || b.amount_cents - a.amount_cents),
    by_day: [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

function rpcComplianceDue(p_org: string, p_days = 30, p_today?: string | null) {
  const t = p_today || today();
  const isStaff = currentMember(p_org)?.role !== "driver";
  const myDrv = currentDriverId();
  const raw: { k: string; sid: string | null; lbl: string; item: string; due: string | null; req: boolean; iid: string | null }[] = [];

  for (const d of tableRows("drivers")) {
    if (d.org_id !== p_org || d.archived_at || (d.termination_date && d.termination_date <= t)) continue;
    if (!isStaff && d.id !== myDrv) continue;
    const lbl = `${d.first_name} ${d.last_name ?? ""}`.trim();
    const mvr = d.mvr_reviewed_on ? addDaysStr(d.mvr_reviewed_on, 365) : null;
    for (const [item, due, req] of [
      ["CDL", d.cdl_expires_on ?? null, true],
      ["Medical card", d.medical_expires_on ?? null, true],
      ["TWIC", d.twic_expires_on ?? null, false],
      ["Hazmat endorsement", d.hazmat_expires_on ?? null, false],
      ["Annual MVR review", mvr, false],
    ] as [string, string | null, boolean][]) {
      raw.push({ k: "driver", sid: d.id, lbl, item, due, req, iid: null });
    }
  }
  if (isStaff) {
    for (const a of tableRows("assets")) {
      if (a.org_id !== p_org || a.archived_at || a.status === "inactive") continue;
      const insp = a.annual_inspection_on ? addDaysStr(a.annual_inspection_on, 365) : null;
      for (const [item, due, req] of [
        ["Registration", a.registration_expires_on ?? null, true],
        ["Insurance", a.insurance_expires_on ?? null, false],
        ["Annual inspection", insp, false],
      ] as [string, string | null, boolean][]) {
        raw.push({ k: a.kind, sid: a.id, lbl: "Unit " + a.unit_number, item, due, req, iid: null });
      }
    }
  }
  for (const c of tableRows("compliance_items")) {
    if (c.org_id !== p_org) continue;
    if (!isStaff && c.driver_id !== myDrv) continue;
    const d = c.driver_id ? tableRows("drivers").find((x) => x.id === c.driver_id) : null;
    const a = c.asset_id ? tableRows("assets").find((x) => x.id === c.asset_id) : null;
    raw.push({
      k: d ? "driver" : a ? a.kind : "company",
      sid: c.driver_id ?? c.asset_id ?? null,
      lbl: d ? `${d.first_name} ${d.last_name ?? ""}`.trim() : a ? `Unit ${a.unit_number}` : "Company",
      item: c.name,
      due: c.expires_on ?? null,
      req: true,
      iid: c.id,
    });
  }

  const out = raw
    .filter((r) => r.due != null || r.req)
    .map((r) => {
      const days_left = r.due ? dayDiff(t, r.due) : null;
      const status = !r.due ? "missing" : days_left! < 0 ? "overdue" : days_left! <= p_days ? "due_soon" : "ok";
      return {
        subject_kind: r.k,
        subject_id: r.sid,
        subject_label: r.lbl,
        item: r.item,
        due_on: r.due,
        days_left,
        status,
        item_id: r.iid,
      };
    });
  const rank = (s: string) => (s === "overdue" ? 0 : s === "missing" ? 1 : s === "due_soon" ? 2 : 3);
  return out.sort((a, b) => rank(a.status) - rank(b.status) || compareVals(a.due_on, b.due_on) || a.subject_label.localeCompare(b.subject_label));
}

function assetMiles(assetId: string): number {
  const readings = tableRows("odometer_readings").filter((o) => o.asset_id === assetId).map((o) => Number(o.miles ?? 0));
  const fuelOdo = tableRows("fuel_purchases").filter((f) => f.truck_id === assetId && f.odometer != null).map((f) => Number(f.odometer));
  const asset = tableRows("assets").find((a) => a.id === assetId);
  return Math.max(Number(asset?.odometer_miles ?? 0), ...readings, ...fuelOdo, 0);
}

function rpcMaintenanceDue(p_org: string, p_asset?: string | null, p_today?: string | null) {
  const t = p_today || today();
  const wos = tableRows("work_orders").filter((w) => w.org_id === p_org && w.status === "open");
  const rows = tableRows("maintenance_schedules")
    .filter((m) => m.org_id === p_org && m.active && (!p_asset || m.asset_id === p_asset))
    .map((m) => {
      const a = tableRows("assets").find((x) => x.id === m.asset_id && !x.archived_at && x.status !== "inactive");
      if (!a) return null;
      const cur = assetMiles(a.id);
      const next_due_on = m.last_done_on && m.every_days ? addDaysStr(m.last_done_on, m.every_days) : null;
      const next_due_miles = m.last_done_miles != null && m.every_miles != null ? Number(m.last_done_miles) + Number(m.every_miles) : null;
      const days_left = next_due_on ? dayDiff(t, next_due_on) : null;
      const miles_left = next_due_miles != null ? next_due_miles - cur : null;
      const status = days_left == null && miles_left == null
        ? "no_history"
        : (days_left != null && days_left < 0) || (miles_left != null && miles_left < 0)
          ? "overdue"
          : (days_left != null && days_left <= (m.remind_days ?? 14)) || (miles_left != null && miles_left <= (m.remind_miles ?? 1000))
            ? "due_soon"
            : "ok";
      const openWo = wos.find((w) => (w.schedule_ids ?? []).includes(m.id))?.number ?? null;
      return {
        schedule_id: m.id,
        asset_id: m.asset_id,
        unit: "Unit " + a.unit_number,
        asset_kind: a.kind,
        name: m.name,
        every_miles: m.every_miles ?? null,
        every_days: m.every_days ?? null,
        last_done_on: m.last_done_on ?? null,
        last_done_miles: m.last_done_miles ?? null,
        current_miles: cur,
        next_due_on,
        next_due_miles,
        days_left,
        miles_left,
        status,
        open_work_order: openWo,
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x);

  const rank = (s: string) => (s === "overdue" ? 0 : s === "due_soon" ? 1 : s === "no_history" ? 2 : 3);
  return rows.sort((a, b) => rank(a.status) - rank(b.status) || Math.min(a.days_left ?? 99999, (a.miles_left ?? 9999900) / 100) - Math.min(b.days_left ?? 99999, (b.miles_left ?? 9999900) / 100));
}

function rpcActionRequired(p_org: string, p_today?: string | null) {
  const t = p_today || today();
  const nowMs = p_today ? new Date(p_today + "T12:00:00Z").getTime() : Date.now();
  const moneyOk = demoHasPerm(p_org, "view_money");
  const out: { kind: string; severity: string; label: string; detail: string; ref_id: string | null; route: string; due_on: string | null }[] = [];

  for (const s of tableRows("load_stops")) {
    if (s.org_id !== p_org || s.arrived_at || !["pickup", "delivery", "relay"].includes(s.type)) continue;
    const l = tableRows("loads").find((x) => x.id === s.load_id);
    if (!l || ["draft", "delivered", "completed", "cancelled", "tonu"].includes(l.status)) continue;
    const appt = s.appt_end || s.appt_start;
    if (appt && new Date(appt).getTime() < nowMs) {
      const place = s.name || [s.address?.city, s.address?.state].filter(Boolean).join(", ");
      const when = new Date(appt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
      out.push({ kind: "late_stop", severity: "high", label: `Load ${l.load_number}: late to ${s.type}`, detail: `${place} · appointment ${when}`, ref_id: l.id, route: `#/load?id=${l.id}`, due_on: localDayOfTs(appt) });
    }
  }
  for (const l of tableRows("loads")) {
    if (l.org_id !== p_org) continue;
    if (["booked", "assigned"].includes(l.status) && !l.carrier_id && !tableRows("load_drivers").some((ld) => ld.load_id === l.id && !ld.rejected_at)) {
      const firstStop = tableRows("load_stops").filter((s) => s.load_id === l.id).sort((a, b) => a.seq - b.seq)[0];
      out.push({ kind: "no_driver", severity: "high", label: `Load ${l.load_number}: no driver`, detail: "Booked with no driver or partner carrier assigned", ref_id: l.id, route: "#/dispatch", due_on: firstStop?.appt_start ? localDayOfTs(firstStop.appt_start) : null });
    }
    if (moneyOk && l.dispatch_mode === "brokered" && ["delivered", "completed", "tonu"].includes(l.status) && ["unpaid", "ready", "scheduled"].includes(l.carrier_pay_status)) {
      const carTot = Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0);
      if (carTot > 0) {
        const car = tableRows("carriers").find((c) => c.id === l.carrier_id);
        out.push({ kind: "carrier_pay", severity: "medium", label: `Load ${l.load_number}: carrier pay due`, detail: `${car?.name || "Partner carrier"} owed ${formatUsdPlain(carTot)}`, ref_id: l.id, route: "#/brokerage", due_on: l.earned_on || null });
      }
    }
    if (["delivered", "completed"].includes(l.status)) {
      const docs = new Set(tableRows("documents").filter((d) => d.load_id === l.id).map((d) => d.type));
      const miss = (l.required_docs ?? []).filter((req: string) => !docs.has(req));
      if (miss.length) {
        out.push({ kind: "missing_docs", severity: "medium", label: `Load ${l.load_number}: paperwork missing`, detail: "Missing " + miss.map((m: string) => (m === "bol" || m === "pod" ? m.toUpperCase() : m.replace(/_/g, " "))).join(", "), ref_id: l.id, route: `#/load?id=${l.id}`, due_on: null });
      }
    }
  }
  for (const c of tableRows("carriers")) {
    if (c.org_id !== p_org || c.archived_at) continue;
    const dates = [c.auto_liability_expires_on, c.cargo_insurance_expires_on].filter(Boolean) as string[];
    if (!dates.length) continue;
    const soonest = dates.sort()[0];
    const diff = dayDiff(t, soonest);
    if (diff <= 30) {
      out.push({
        kind: "carrier_compliance",
        severity: diff < 0 ? "high" : "medium",
        label: `${c.name}: carrier COI expiring`,
        detail: diff < 0 ? `Insurance expired ${Math.abs(diff)} days ago` : `Insurance expires in ${diff} days`,
        ref_id: c.id,
        route: `#/rec?kind=carrier&id=${c.id}`,
        due_on: soonest,
      });
    }
  }
  if (moneyOk) {
    for (const i of tableRows("invoices")) {
      if (i.org_id !== p_org || ["paid", "void", "draft"].includes(i.status)) continue;
      const bal = Number(i.total_cents ?? 0) - Number(i.paid_cents ?? 0);
      if (i.due_on && i.due_on < t && bal > 0) {
        const cust = tableRows("customers").find((c) => c.id === i.customer_id);
        out.push({ kind: "overdue_invoice", severity: "high", label: `Invoice ${i.number} is overdue`, detail: `${cust?.name || "Customer"} owes ${formatUsdPlain(bal)} · ${dayDiff(i.due_on, t)} days late`, ref_id: i.id, route: `#/invoice?id=${i.id}`, due_on: i.due_on });
      }
    }
  }
  for (const cd of rpcComplianceDue(p_org, 30, t)) {
    if (!["overdue", "missing", "due_soon"].includes(cd.status)) continue;
    out.push({
      kind: "compliance",
      severity: cd.status === "due_soon" ? "medium" : "high",
      label: `${cd.subject_label}: ${cd.item}`,
      detail: cd.status === "overdue" ? `Expired ${Math.abs(cd.days_left ?? 0)} days ago` : cd.status === "missing" ? "Not on file" : `Expires in ${cd.days_left} days`,
      ref_id: cd.item_id ?? cd.subject_id,
      route: "#/compliance",
      due_on: cd.due_on,
    });
  }
  for (const md of rpcMaintenanceDue(p_org, null, t)) {
    if (!["overdue", "due_soon"].includes(md.status)) continue;
    const dl = md.days_left, ml = md.miles_left;
    const bits = [md.status === "overdue" ? "Overdue" : "Due soon",
      dl != null ? (dl < 0 ? `${Math.abs(dl)} days late` : `in ${dl} days`) : null,
      ml != null ? (ml < 0 ? `${Math.abs(ml).toLocaleString("en-US")} mi over` : `${ml.toLocaleString("en-US")} mi left`) : null].filter(Boolean);
    out.push({ kind: "maintenance", severity: md.status === "overdue" ? "high" : "medium", label: `${md.unit}: ${md.name}`, detail: bits.join(" · "), ref_id: md.schedule_id, route: "#/compliance", due_on: null });
  }
  return out.sort((a, b) => (a.severity === "high" ? 0 : 1) - (b.severity === "high" ? 0 : 1) || compareVals(a.due_on, b.due_on) || a.label.localeCompare(b.label));
}

function rpcReportBy(p_org: string, p_dim: string, p_from: string, p_to: string) {
  const moneyOk = demoHasPerm(p_org, "view_money");
  const facPct = demoOrgFactoringPct(p_org);
  const baseLoads = tableRows("loads").filter((l) => l.org_id === p_org && !["draft", "cancelled"].includes(l.status) && (l.earned_on || localDayOfTs(l.created_at)) >= p_from && (l.earned_on || localDayOfTs(l.created_at)) <= p_to);
  const validSettIds = new Set(tableRows("settlements").filter((s) => s.status !== "void").map((s) => s.id));
  const agg = new Map<string, { key_id: string | null; label: string; loads: number; miles: number; rev: number; pay: number; exp: number }>();

  const bump = (key: string, keyId: string | null, label: string, share: number, l: R) => {
    const rev = loadRevenueCents(l);
    const drvPay = tableRows("settlement_lines").filter((sl) => sl.load_id === l.id && sl.direction === "earning" && validSettIds.has(sl.settlement_id)).reduce((a, b) => a + Number(b.amount_cents ?? 0), 0);
    const carPay = l.dispatch_mode === "brokered" ? Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0) : 0;
    const pay = drvPay + carPay;
    const facFee = facPct > 0 ? Math.round(rev * facPct) : 0;
    const exp = tableRows("expenses").filter((e) => e.load_id === l.id).reduce((a, b) => a + Number(b.amount_cents ?? 0), 0) + facFee;
    const mi = Number(l.loaded_miles ?? 0) + Number(l.empty_miles ?? 0);
    const cur = agg.get(key) ?? { key_id: keyId, label, loads: 0, miles: 0, rev: 0, pay: 0, exp: 0 };
    cur.loads += share;
    cur.miles += mi * share;
    cur.rev += rev * share;
    cur.pay += pay * share;
    cur.exp += exp * share;
    agg.set(key, cur);
  };

  for (const l of baseLoads) {
    if (p_dim === "driver") {
      const lds = tableRows("load_drivers").filter((x) => x.load_id === l.id && !x.rejected_at);
      const totLeg = lds.reduce((a, b) => a + Number(b.leg_miles ?? 0), 0);
      const allPos = lds.length > 0 && lds.every((x) => Number(x.leg_miles ?? 0) > 0);
      for (const x of lds) {
        const d = tableRows("drivers").find((r) => r.id === x.driver_id);
        const share = allPos ? Number(x.leg_miles) / totLeg : 1 / lds.length;
        bump(x.driver_id, x.driver_id, d ? `${d.first_name} ${d.last_name}` : "No driver", share, l);
      }
    } else if (p_dim === "truck" || p_dim === "trailer") {
      const id = p_dim === "truck" ? l.truck_id : l.trailer_id;
      const a = id ? tableRows("assets").find((x) => x.id === id) : null;
      const label = a ? `${p_dim === "truck" ? "Truck" : "Trailer"} ${a.unit_number}` : `No ${p_dim}`;
      bump(id || "_none", id || null, label, 1, l);
    } else if (p_dim === "customer") {
      const c = l.customer_id ? tableRows("customers").find((x) => x.id === l.customer_id) : null;
      bump(l.customer_id || "_none", l.customer_id || null, c?.name || "No customer", 1, l);
    } else if (p_dim === "carrier") {
      if (l.carrier_id) {
        const car = tableRows("carriers").find((x) => x.id === l.carrier_id);
        bump(l.carrier_id, l.carrier_id, car?.name || "Partner carrier", 1, l);
      }
    } else if (p_dim === "dispatcher") {
      const m = l.dispatcher_id ? tableRows("members").find((x) => x.id === l.dispatcher_id) : null;
      const lbl = m ? [m.first_name, m.last_name].filter(Boolean).join(" ") || "No dispatcher" : "No dispatcher";
      bump(l.dispatcher_id || "_none", l.dispatcher_id || null, lbl, 1, l);
    } else if (p_dim === "lane") {
      const stops = tableRows("load_stops").filter((s) => s.load_id === l.id).sort((a, b) => a.seq - b.seq);
      const city = (s?: R) => (s ? [s.address?.city, s.address?.state].filter(Boolean).join(", ") : "");
      const lane = stops.length >= 2 ? `${city(stops[0])} → ${city(stops[stops.length - 1])}` : "No stops";
      bump(lane, null, lane, 1, l);
    }
  }

  return [...agg.values()]
    .map((a) => {
      const rev = Math.round(a.rev), pay = Math.round(a.pay), exp = Math.round(a.exp);
      return {
        key_id: a.key_id,
        label: a.label,
        loads: Math.round(a.loads * 100) / 100,
        miles: Math.round(a.miles * 10) / 10,
        revenue_cents: moneyOk ? rev : null,
        driver_pay_cents: moneyOk ? pay : null,
        expense_cents: moneyOk ? exp : null,
        profit_cents: moneyOk ? (rev - pay - exp) : null,
        rate_per_mile: moneyOk && a.miles > 0 ? Math.round((rev / a.miles) * 100) / 100 : null,
      };
    })
    .sort((a, b) => (b.profit_cents ?? 0) - (a.profit_cents ?? 0) || b.loads - a.loads);
}

function rpcIftaReport(p_org: string, p_quarter: string, p_truck?: string | null) {
  const [qStart, qEnd] = quarterRange(p_quarter);
  const exempt = new Set(["AK", "AZ", "DC", "HI", "NM", "NY", "OR", "KY-NONE"]); // WY/WA/etc are IFTA; non-IFTA jurisdictions in US/CA
  const nonIfta = new Set(["AK", "DC", "HI", "AK"]);
  void exempt;
  const milesRows = tableRows("load_state_miles").filter((m) => m.org_id === p_org && (!p_truck || m.truck_id === p_truck) && (m.traveled_on || localDayOfTs(m.created_at)) >= qStart && (m.traveled_on || localDayOfTs(m.created_at)) <= qEnd);
  const fuelRows = tableRows("fuel_purchases").filter((f) => f.org_id === p_org && (!p_truck || f.truck_id === p_truck) && localDayOfTs(f.purchased_at) >= qStart && localDayOfTs(f.purchased_at) <= qEnd);

  const miles = milesRows.reduce((s, r) => s + Number(r.miles ?? 0), 0);
  const gallons = fuelRows.reduce((s, r) => s + Number(r.gallons ?? 0), 0);
  const mpg = miles > 0 && gallons > 0 ? Math.round((miles / gallons) * 100) / 100 : null;
  const warnings: string[] = [];
  if (miles > 0 && gallons === 0) warnings.push("Miles are on file but no fuel buys. Add the fuel receipts or fuel card file.");
  if (gallons > 0 && miles === 0) warnings.push("Fuel buys are on file but no miles. Add the state miles for your loads.");

  const stMap = new Map<string, { mi: number; gal: number }>();
  for (const m of milesRows) {
    const st = String(m.state || "").toUpperCase();
    const c = stMap.get(st) ?? { mi: 0, gal: 0 };
    c.mi += Number(m.miles ?? 0);
    stMap.set(st, c);
  }
  for (const f of fuelRows) {
    const st = String(f.state || "").toUpperCase();
    const c = stMap.get(st) ?? { mi: 0, gal: 0 };
    c.gal += Number(f.gallons ?? 0);
    stMap.set(st, c);
  }

  let taxable_miles = 0, tax_cents = 0, tax_complete = true;
  const rows = [...stMap.keys()].sort().map((st) => {
    const { mi, gal } = stMap.get(st)!;
    const isExempt = nonIfta.has(st);
    const rateRow = tableRows("ifta_rates").find((r) => r.quarter === qStart && r.jurisdiction === st);
    const rate = rateRow ? Number(rateRow.rate_cents_per_gal) : null;
    const sur = rateRow ? Number(rateRow.surcharge_cents_per_gal ?? 0) : 0;
    const tmi = isExempt ? 0 : Math.round(mi * 10) / 10;
    const tgal = mpg && !isExempt ? Math.round((tmi / mpg) * 1000) / 1000 : 0;
    const net_gal = isExempt ? 0 : Math.round((tgal - gal) * 1000) / 1000;
    const tax = isExempt ? 0 : rate == null || mpg == null ? null : Math.round(net_gal * rate + tgal * sur);
    if (!isExempt && rate == null) warnings.push(`No ${st} tax rate on file for this quarter. Tax for ${st} is left blank.`);
    if (gal > 0 && mi === 0) warnings.push(`Fuel bought in ${st} but no miles in ${st}. Check the state or add the miles.`);
    taxable_miles += tmi;
    if (tax == null) tax_complete = false; else tax_cents += tax;
    return {
      state: st,
      ifta_member: !isExempt,
      miles: Math.round(mi * 10) / 10,
      taxable_miles: tmi,
      taxable_gallons: tgal,
      paid_gallons: Math.round(gal * 1000) / 1000,
      net_gallons: net_gal,
      rate_cents_per_gal: rate,
      surcharge_cents_per_gal: sur,
      tax_cents: tax,
    };
  });

  return {
    quarter: qStart,
    end: qEnd,
    miles: Math.round(miles * 10) / 10,
    taxable_miles: Math.round(taxable_miles * 10) / 10,
    gallons: Math.round(gallons * 1000) / 1000,
    mpg,
    tax_cents: tax_complete ? tax_cents : null,
    tax_complete,
    rows,
    warnings,
  };
}

function rpcPerDiem(p_org: string, p_driver: string, p_from: string, p_to: string) {
  const org = tableRows("organizations").find((o) => o.id === p_org);
  const rate = Number(org?.settings?.per_diem?.rate_cents ?? 8000);
  const daySet = new Set<string>();
  const myLoads = new Set(tableRows("load_drivers").filter((ld) => ld.driver_id === p_driver && !ld.rejected_at).map((ld) => ld.load_id));
  for (const l of tableRows("loads")) {
    if (l.org_id !== p_org || !myLoads.has(l.id) || ["draft", "cancelled", "tonu"].includes(l.status)) continue;
    const stops = tableRows("load_stops").filter((s) => s.load_id === l.id);
    const starts = stops.map((s) => s.arrived_at || s.appt_start).filter(Boolean).sort();
    const ends = stops.map((s) => s.departed_at || s.arrived_at || s.appt_end || s.appt_start).filter(Boolean).sort();
    if (!starts.length || !ends.length) continue;
    const a = localDayOfTs(starts[0]), b = localDayOfTs(ends[ends.length - 1]);
    for (let cur = a; cur <= b; cur = addDaysStr(cur, 1)) daySet.add(cur);
  }
  const sorted = [...daySet].sort();
  const trips: { start: string; end: string; days: number; full_days: number; partial_days: number; amount_cents: number }[] = [];
  for (const d of sorted) {
    const prev = trips[trips.length - 1];
    if (prev && dayDiff(prev.end, d) === 1) { prev.end = d; prev.days += 1; }
    else trips.push({ start: d, end: d, days: 1, full_days: 0, partial_days: 0, amount_cents: 0 });
  }
  const matched = trips.filter((t) => t.end >= p_from && t.start <= p_to).map((t) => {
    const full_days = Math.max(t.days - 2, 0);
    const partial_days = t.days < 2 ? 0 : 2;
    const amount_cents = t.days < 2 ? 0 : Math.round(rate * full_days + rate * 0.75 * 2);
    return { ...t, full_days, partial_days, amount_cents };
  });
  const days_away = matched.reduce((s, t) => s + t.days, 0);
  const amount_cents = matched.reduce((s, t) => s + t.amount_cents, 0);
  return { rate_cents: rate, deductible_pct: 0.8, trips: matched, days_away, amount_cents, deductible_cents: Math.round(amount_cents * 0.8) };
}

function rpcPayPending(p_org: string, p_end: string) {
  const validSett = new Set(tableRows("settlements").filter((s) => s.status !== "void").map((s) => s.id));
  return tableRows("drivers")
    .filter((d) => d.org_id === p_org && (!d.termination_date || d.termination_date > p_end))
    .map((d) => {
      const driverSetts = tableRows("settlements").filter((s) => s.driver_id === d.id && s.status !== "void");
      const paidLoadIds = new Set(tableRows("settlement_lines").filter((sl) => validSett.has(sl.settlement_id) && sl.pay_rule_id && tableRows("settlements").find((s) => s.id === sl.settlement_id)?.driver_id === d.id).map((sl) => sl.load_id));
      const loads = tableRows("load_drivers").filter((ld) => {
        if (ld.driver_id !== d.id || ld.rejected_at) return false;
        const l = tableRows("loads").find((x) => x.id === ld.load_id);
        return l && ["delivered", "completed", "tonu"].includes(l.status) && deliveredOn(l.id) <= p_end && !paidLoadIds.has(l.id);
      }).length;
      const expenses = tableRows("expenses").filter((e) => e.driver_id === d.id && !e.settled_line_id && !!e.driver_paid !== !!e.charge_to_driver && e.spent_on <= p_end).length;
      const last_period_end = driverSetts.map((s) => s.period_end).sort().pop() ?? null;
      const open_drafts = driverSetts.filter((s) => s.status === "draft").length;
      return {
        driver_id: d.id,
        driver_name: `${d.first_name ?? ""} ${d.last_name ?? ""}`.trim(),
        employment_type: d.employment_type,
        has_profile: !!d.pay_profile_id,
        loads,
        expenses,
        last_period_end,
        open_drafts,
      };
    })
    .sort((a, b) => a.driver_name.localeCompare(b.driver_name));
}

function rpcBuildSettlement(p_org: string, p_driver: string, p_start: string, p_end: string, p_notes?: string | null, p_supersedes?: string | null) {
  const d = tableRows("drivers").find((x) => x.id === p_driver && x.org_id === p_org);
  if (!d) throw new Error("driver not in org");
  if (!p_start || !p_end || p_end < p_start) throw new Error("pick a pay period");
  const weeks = Math.max(1, Math.round((dayDiff(p_start, p_end) + 1) / 7));
  const sched = tableRows("pay_schedules").find((x) => x.org_id === p_org && x.is_default);
  const st = insertRow("settlements", {
    org_id: p_org,
    number: nextNumber(p_org, "settlement", "S-"),
    period_start: p_start,
    period_end: p_end,
    driver_id: p_driver,
    notes: p_notes || null,
    supersedes_id: p_supersedes || null,
    pay_schedule_id: sched?.id ?? null,
    status: "draft",
  });
  const paidLoadIds = new Set(
    tableRows("settlement_lines")
      .filter((sl) => {
        const s = tableRows("settlements").find((x) => x.id === sl.settlement_id);
        return s && s.driver_id === p_driver && s.status !== "void" && sl.pay_rule_id;
      })
      .map((sl) => sl.load_id),
  );
  for (const ld of tableRows("load_drivers").filter((x) => x.driver_id === p_driver && !x.rejected_at)) {
    const l = tableRows("loads").find((x) => x.id === ld.load_id && x.org_id === p_org);
    const dt = l ? deliveredOn(l.id) : "";
    if (!l || !["delivered", "completed", "tonu"].includes(l.status) || dt > p_end || paidLoadIds.has(l.id)) continue;
    const profileId = ld.pay_profile_id || d.pay_profile_id;
    if (!profileId) continue;
    const rules = tableRows("pay_rules").filter((r) => r.pay_profile_id === profileId && r.effective_from <= dt && (!r.effective_to || r.effective_to >= dt) && !["commission_pct", "weekly_flat", "per_hour", "layover_flat"].includes(r.kind));
    const prof = tableRows("pay_profiles").find((x) => x.id === profileId);
    const isTeam = ["primary", "team"].includes(ld.role) && tableRows("load_drivers").filter((y) => y.load_id === l.id && ["primary", "team"].includes(y.role) && !y.rejected_at).length > 1;
    for (const r of rules) {
      let amt = 0, q: number | null = null, text = "";
      const loaded = Number(ld.leg_miles ?? l.loaded_miles ?? 0);
      const empty = ld.leg_miles == null ? Number(l.empty_miles ?? 0) : 0;
      if (r.kind === "per_loaded_mile") { q = loaded; amt = q * Number(r.rate_cents ?? 0); text = `${q} loaded mi × ${r.rate_cents}¢`; }
      else if (r.kind === "per_empty_mile") { q = empty; amt = q * Number(r.rate_cents ?? 0); text = `${q} empty mi × ${r.rate_cents}¢`; }
      else if (r.kind === "per_total_mile") { q = loaded + empty; amt = q * Number(r.rate_cents ?? 0); text = `${q} mi × ${r.rate_cents}¢`; }
      else if (r.kind === "flat_per_load") { q = 1; amt = Number(r.rate_cents ?? 0); text = `flat ${formatUsdPlain(amt)}`; }
      else if (r.kind === "revenue_pct") {
        const base = r.pct_basis === "linehaul" ? Number(l.linehaul_cents) : loadRevenueCents(l);
        amt = base * Number(r.pct ?? 0);
        text = `${Math.round(Number(r.pct) * 100)}% of ${formatUsdPlain(base)} ${r.pct_basis === "linehaul" ? "linehaul" : "gross"}`;
      } else if (r.kind === "fsc_pct") {
        amt = Number(l.fuel_surcharge_cents) * Number(r.pct ?? 0);
        text = `${Math.round(Number(r.pct) * 100)}% of fuel surcharge`;
      } else if (r.kind === "per_stop") {
        const sc = tableRows("load_stops").filter((s) => s.load_id === l.id && ["pickup", "delivery"].includes(s.type)).length;
        q = Math.max(sc - Number(r.free_units ?? 0), 0);
        amt = q * Number(r.rate_cents ?? 0);
        text = `${q} paid stops`;
      } else continue;
      if (isTeam) amt *= Number(prof?.team_split ?? 0.5);
      if (r.min_cents != null && amt < r.min_cents) amt = r.min_cents;
      if (Math.round(amt) <= 0) continue;
      insertRow("settlement_lines", {
        org_id: p_org, settlement_id: st.id, direction: "earning",
        description: `Load ${l.load_number} · Driver pay`, load_id: l.id, pay_rule_id: r.id,
        quantity: q, unit_rate_cents: r.kind.includes("pct") ? null : r.rate_cents,
        amount_cents: Math.round(amt), calc_trace: { text, delivered_on: dt, role: ld.role },
      });
    }
  }
  for (const r of tableRows("pay_rules").filter((x) => x.pay_profile_id === d.pay_profile_id && x.kind === "weekly_flat" && Number(x.rate_cents) > 0 && x.effective_from <= p_end && (!x.effective_to || x.effective_to >= p_start))) {
    insertRow("settlement_lines", { org_id: p_org, settlement_id: st.id, direction: "earning", description: "Weekly salary", pay_rule_id: r.id, quantity: weeks, unit_rate_cents: r.rate_cents, amount_cents: Math.round(weeks * Number(r.rate_cents)), calc_trace: { text: `${weeks} wk × ${formatUsdPlain(Number(r.rate_cents))}` } });
  }
  for (const e of tableRows("expenses").filter((x) => x.org_id === p_org && x.driver_id === p_driver && !x.settled_line_id && x.spent_on <= p_end && !!x.driver_paid !== !!x.charge_to_driver)) {
    const line = insertRow("settlement_lines", {
      org_id: p_org, settlement_id: st.id, direction: e.driver_paid ? "reimbursement" : "deduction",
      description: [e.category.replace(/_/g, " "), e.vendor, e.description].filter(Boolean).join(" · "),
      load_id: e.load_id, expense_id: e.id, deduction_kind: e.category, amount_cents: e.amount_cents,
      calc_trace: { text: `${e.driver_paid ? "you paid" : "company paid"} ${e.spent_on}` },
    });
    e.settled_line_id = line.id;
  }
  recalcSettlement(st.id);
  return st.id;
}

function rpcFleetPositions(p_org: string) {
  const now = Date.now();
  return tableRows("drivers")
    .filter((d) => d.org_id === p_org && !d.archived_at)
    .map((d) => {
      const pings = PINGS.filter((p) => p.driver_id === d.id).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));
      const p = pings[0] ?? null;
      const l = tableRows("loads").find((x) => x.org_id === p_org && ["en_route_pickup", "at_pickup", "in_transit", "at_delivery", "accepted"].includes(x.status) && tableRows("load_drivers").some((ld) => ld.load_id === x.id && ld.driver_id === d.id && !ld.rejected_at));
      const aa = tableRows("asset_assignments").find((x) => x.org_id === p_org && x.driver_id === d.id && !x.ends_on);
      const truck = tableRows("assets").find((a) => a.id === (l?.truck_id ?? p?.truck_id ?? aa?.truck_id))
        ?? tableRows("assets").find((a) => a.org_id === p_org && a.owner_driver_id === d.id && a.kind === "truck" && !a.archived_at);
      const trailer = tableRows("assets").find((a) => a.id === (l?.trailer_id ?? aa?.trailer_id));
      const stops = l ? tableRows("load_stops").filter((s) => s.load_id === l.id && !s.departed_at).sort((a, b) => a.seq - b.seq) : [];
      const ns = stops[0];
      let next_stop = null;
      if (ns) {
        const distMi = p && ns.lat != null ? Math.round(Math.hypot((ns.lat - p.lat) * 69, (ns.lng - p.lng) * 53) * 1.15) : 180;
        const spd = Math.max(Number(p?.speed_mph || 55), 35);
        const minsRem = Math.max(Math.round((distMi / spd) * 60), 5);
        const eta = new Date((p ? new Date(p.recorded_at).getTime() : now) + minsRem * 60000).toISOString();
        next_stop = {
          seq: ns.seq, type: ns.type, name: ns.name, city: ns.address?.city, state: ns.address?.state,
          miles: distMi, minutes_remaining: minsRem, eta, appt_start: ns.appt_start, appt_end: ns.appt_end,
          arrived_at: ns.arrived_at ?? null,
        };
      }
      const loadDocs = l ? [...new Set(tableRows("documents").filter((doc) => doc.load_id === l.id && doc.org_id === p_org).map((doc) => doc.type))] : [];
      return {
        driver_id: d.id,
        driver_name: `${d.first_name} ${d.last_name ?? ""}`.trim(),
        phone: d.phone ?? null,
        cdl_number: d.cdl_number ?? null,
        cdl_state: d.cdl_state ?? null,
        cdl_class: d.cdl_class ?? "A",
        cdl_expires_on: d.cdl_expires_on ?? null,
        medical_expires_on: d.medical_expires_on ?? null,
        lat: p?.lat ?? null,
        lng: p?.lng ?? null,
        speed_mph: p?.speed_mph ?? null,
        heading: p?.heading ?? null,
        recorded_at: p?.recorded_at ?? null,
        stale: !p || now - new Date(p.recorded_at).getTime() > 30 * 60000,
        truck: truck?.unit_number ?? null,
        truck_id: truck?.id ?? null,
        truck_plate: truck?.plate ?? null,
        truck_plate_state: truck?.plate_state ?? null,
        truck_make_model: truck ? [truck.year, truck.make, truck.model].filter(Boolean).join(" ") : null,
        truck_vin: truck?.vin ?? null,
        truck_odometer: truck?.odometer_miles ?? null,
        reg_expires_on: truck?.registration_expires_on ?? null,
        ins_policy: truck?.insurance_policy ?? null,
        ins_expires_on: truck?.insurance_expires_on ?? null,
        annual_inspection_on: truck?.annual_inspection_on ?? null,
        eld_provider: truck?.eld_provider ?? null,
        trailer: trailer?.unit_number ?? null,
        load: l ? {
          id: l.id, load_number: l.load_number, status: l.status,
          commodity: l.commodity ?? null, weight_lbs: l.weight_lbs ?? null,
          seal_number: l.seal_number ?? null, loaded_miles: l.loaded_miles ?? null,
          docs: loadDocs,
        } : null,
        next_stop,
      };
    });
}

function rpcMessageThread(p_org: string, p_driver?: string | null, p_limit = 100) {
  const drvId = currentMember(p_org)?.role === "driver" ? currentDriverId() : p_driver;
  const drv = tableRows("drivers").find((d) => d.id === drvId && d.org_id === p_org);
  if (!drv) return [];
  return tableRows("messages")
    .filter((m) => m.org_id === p_org && m.driver_id === drv.id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, Math.min(Math.max(p_limit, 1), 500))
    .map((m) => {
      const l = m.load_id ? tableRows("loads").find((x) => x.id === m.load_id) : null;
      const mb = m.sender_member_id ? tableRows("members").find((x) => x.id === m.sender_member_id) : null;
      const from_driver = !m.sender_member_id || (!!drv.member_id && m.sender_member_id === drv.member_id);
      return {
        id: m.id,
        body: m.body,
        kind: m.kind,
        created_at: m.created_at,
        read_at: m.read_at ?? null,
        require_ack: !!m.require_ack,
        acknowledged_at: m.acknowledged_at ?? null,
        load_id: m.load_id ?? null,
        load_number: l?.load_number ?? null,
        document_id: m.document_id ?? null,
        from_driver,
        sender: from_driver ? null : [mb?.first_name, mb?.last_name].filter(Boolean).join(" ") || "Dispatch",
      };
    });
}

function rpcGlobalSearch(p_org: string, p_q: string, p_limit = 5) {
  const q = (p_q || "").trim().toLowerCase();
  if (q.length < 2) return [];
  const dig = q.replace(/\D/g, "");
  const moneyOk = demoHasPerm(p_org, "view_money");
  const hits: { kind: string; id: string; title: string; sub?: string }[] = [];

  const loads = tableRows("loads").filter((l) => {
    if (l.org_id !== p_org) return false;
    const c = tableRows("customers").find((x) => x.id === l.customer_id);
    const stops = tableRows("load_stops").filter((s) => s.load_id === l.id);
    return l.load_number?.toLowerCase().includes(q)
      || l.customer_ref?.toLowerCase().includes(q)
      || c?.name?.toLowerCase().includes(q)
      || (l.po_numbers ?? []).some((po: string) => po.toLowerCase().includes(q))
      || stops.some((s) => s.name?.toLowerCase().includes(q) || s.address?.city?.toLowerCase().includes(q) || s.ref_number?.toLowerCase().includes(q));
  }).slice(0, p_limit);
  for (const l of loads) {
    const c = tableRows("customers").find((x) => x.id === l.customer_id);
    const stops = tableRows("load_stops").filter((s) => s.load_id === l.id).sort((a, b) => a.seq - b.seq);
    const lane = stops.length ? [stops[0]?.address?.city, stops[stops.length - 1]?.address?.city].filter(Boolean).join(" → ") : "";
    hits.push({ kind: "load", id: l.id, title: l.load_number, sub: [c?.name, l.customer_ref, lane, l.status.replace(/_/g, " ")].filter(Boolean).join(" · ") });
  }

  for (const c of tableRows("carriers").filter((c) => c.org_id === p_org && (c.name?.toLowerCase().includes(q) || c.dba_name?.toLowerCase().includes(q) || c.mc_number?.toLowerCase().includes(q) || c.dot_number?.toLowerCase().includes(q))).slice(0, p_limit)) {
    hits.push({ kind: "carrier", id: c.id, title: c.name, sub: [c.mc_number ? `MC ${c.mc_number}` : null, c.phone, c.onboarding_status].filter(Boolean).join(" · ") });
  }
  for (const d of tableRows("drivers").filter((d) => d.org_id === p_org && (`${d.first_name} ${d.last_name}`.toLowerCase().includes(q) || d.email?.toLowerCase().includes(q) || d.driver_code?.toLowerCase().includes(q) || (dig.length >= 3 && (d.phone || "").replace(/\D/g, "").includes(dig)))).slice(0, p_limit)) {
    hits.push({ kind: "driver", id: d.id, title: `${d.first_name} ${d.last_name}`, sub: [d.phone, d.email, d.dispatch_blocked ? "blocked" : null, d.archived_at ? "archived" : null].filter(Boolean).join(" · ") });
  }
  for (const a of tableRows("assets").filter((a) => a.org_id === p_org && (a.unit_number?.toLowerCase().includes(q) || a.vin?.toLowerCase().includes(q) || a.plate?.toLowerCase().includes(q) || `${a.make ?? ""} ${a.model ?? ""}`.toLowerCase().includes(q))).slice(0, p_limit)) {
    hits.push({ kind: a.kind, id: a.id, title: `${a.kind === "truck" ? "Truck" : "Trailer"} ${a.unit_number}`, sub: [[a.year, a.make, a.model].filter(Boolean).join(" "), a.plate, a.status !== "active" ? a.status.replace(/_/g, " ") : null].filter(Boolean).join(" · ") });
  }
  for (const c of tableRows("customers").filter((c) => c.org_id === p_org && (c.name?.toLowerCase().includes(q) || c.mc_number?.toLowerCase().includes(q) || c.billing_email?.toLowerCase().includes(q))).slice(0, p_limit)) {
    hits.push({ kind: "customer", id: c.id, title: c.name, sub: [c.mc_number ? `MC ${c.mc_number}` : null, c.phone].filter(Boolean).join(" · ") });
  }
  for (const lo of tableRows("locations").filter((lo) => lo.org_id === p_org && (lo.name?.toLowerCase().includes(q) || lo.address?.city?.toLowerCase().includes(q))).slice(0, p_limit)) {
    hits.push({ kind: "location", id: lo.id, title: lo.name, sub: [lo.address?.city, lo.address?.state].filter(Boolean).join(", ") });
  }
  if (moneyOk) {
    for (const i of tableRows("invoices").filter((i) => i.org_id === p_org && (i.number?.toLowerCase().includes(q) || tableRows("customers").find((c) => c.id === i.customer_id)?.name?.toLowerCase().includes(q))).slice(0, p_limit)) {
      const c = tableRows("customers").find((x) => x.id === i.customer_id);
      hits.push({ kind: "invoice", id: i.id, title: `Invoice ${i.number}`, sub: [c?.name, i.status, i.total_cents].filter(Boolean).join(" · ") });
    }
    for (const s of tableRows("settlements").filter((s) => s.org_id === p_org && (s.number?.toLowerCase().includes(q) || (() => { const d = tableRows("drivers").find((x) => x.id === s.driver_id); return d ? `${d.first_name} ${d.last_name}`.toLowerCase().includes(q) : false; })())).slice(0, p_limit)) {
      const d = tableRows("drivers").find((x) => x.id === s.driver_id);
      hits.push({ kind: "settlement", id: s.id, title: `Pay ${s.number}`, sub: [d ? `${d.first_name} ${d.last_name}` : null, `${s.period_start}–${s.period_end}`, s.status].filter(Boolean).join(" · ") });
    }
  }
  return hits;
}


// ---- Attention events (Today page) ------------------------------------------
// In-memory stand-in for db/events.sql. Open events come from action_required;
// a few "handled for you" receipts are seeded so Undo can be tried.
type DemoEvent = { id: string; org_id: string; event_no: number; code: string; title: string; detail: string; urgency: string; status: string; route: string | null; due_on: string | null; subject_kind: string | null; subject_id: string | null; who: string[]; receipt: R | null; created_at: string; money_gated: boolean; snoozed_until: string | null; undone_at: string | null };
const demoEvents = new Map<string, DemoEvent>();
const KIND_EVENT: Record<string, [number, string, boolean]> = {
  late_stop: [20, "eta_slips_past_appointment", false], no_driver: [9, "load_has_no_driver", false], carrier_pay: [78, "carrier_pay_due", true],
  missing_docs: [36, "pod_needed", false], carrier_compliance: [76, "carrier_coi_authority_expiring", false],
  overdue_invoice: [43, "invoice_due_soon_overdue", true], maintenance: [73, "service_due_by_miles_date", false],
};
// Same escalation as sync_attention_events in db/events.sql.
function demoUrgency(kind: string, severity: string, due_on: string | null, t: string): string {
  switch (kind) {
    case "no_driver": return due_on && due_on <= t ? "now" : "today";
    case "late_stop": return "now";
    case "maintenance": return severity === "high" ? "today" : "week";
    case "carrier_compliance": return severity === "high" ? "now" : "today";
    default: return "today";
  }
}
function rpcSyncAttention(p_org: string, p_today?: string | null): number {
  let n = 0;
  const nowIso = new Date().toISOString();
  const t = p_today || today();
  for (const c of rpcComplianceDue(p_org, 30, t)) {
    if (!["overdue", "missing", "due_soon"].includes(c.status)) continue;
    const id = `ev-compliance-${c.subject_id}-${c.item}`;
    if (demoEvents.has(id)) continue;
    const driver = c.subject_kind === "driver";
    const [no, code]: [number, string] = driver ? (c.status === "due_soon" ? [63, "driver_doc_expiring"] : [64, "driver_doc_expired"])
      : /insur/i.test(c.item) ? [66, "insurance_coi_expiring"] : [65, "truck_trailer_doc_expiring"];
    const dl = c.days_left ?? 0;
    const urgency = c.status === "overdue" ? "now" : c.status === "missing" ? (driver ? "now" : "today") : dl <= 7 ? "now" : dl <= 14 ? "today" : "week";
    const detail = c.status === "overdue" ? `Expired ${Math.abs(dl)} days ago` : c.status === "missing" ? "Not on file" : `Expires in ${dl} days`;
    demoEvents.set(id, { id, org_id: p_org, event_no: no, code, title: `${c.subject_label}: ${c.item}`, detail, urgency, status: "open", route: "#/compliance", due_on: c.due_on, subject_kind: c.subject_kind, subject_id: c.subject_id, who: [], receipt: null, created_at: nowIso, money_gated: false, snoozed_until: null, undone_at: null });
    n++;
  }
  for (const a of rpcActionRequired(p_org, p_today)) {
    if (a.kind === "compliance") continue;
    const id = `ev-${a.kind}-${a.ref_id ?? a.label}`;
    if (demoEvents.has(id)) continue;
    const [no, code, gated] = KIND_EVENT[a.kind] ?? [0, a.kind, false];
    const urgency = demoUrgency(a.kind, a.severity, a.due_on, t);
    demoEvents.set(id, { id, org_id: p_org, event_no: no, code, title: a.label, detail: a.detail, urgency, status: "open", route: a.route, due_on: a.due_on, subject_kind: a.kind, subject_id: a.ref_id, who: [], receipt: null, created_at: nowIso, money_gated: gated, snoozed_until: null, undone_at: null });
    n++;
  }
  const seeds: [string, number, string, string, string, boolean][] = [
    ["ev-ai-fuel", 56, "fuel_card_transaction_imported", "Fuel receipt matched to truck 101", "Pilot #482, Gary IN · logged to IFTA", false],
    ["ev-ai-inv", 42, "invoice_sent_to_broker_factoring", "Invoice sent to factoring", "Rate con, BOL and POD attached", true],
    ["ev-ai-arr", 28, "arrived_at_shipper_receiver", "Driver arrived at shipper", "Check-in time saved from GPS", false],
  ];
  for (const [id, no, code, title, detail, gated] of seeds) {
    if (demoEvents.has(id)) continue;
    demoEvents.set(id, { id, org_id: p_org, event_no: no, code, title, detail, urgency: "fyi", status: "handled_by_ai", route: null, due_on: null, subject_kind: null, subject_id: null, who: ["ai"], receipt: { undo: null }, created_at: new Date(Date.now() - 3600_000).toISOString(), money_gated: gated, snoozed_until: null, undone_at: null });
    n++;
  }
  return n;
}
function demoEventFor(id: string): DemoEvent {
  const e = demoEvents.get(id);
  if (!e) throw new Error("event not found");
  return e;
}
function rpcTodayFeed(p_org: string) {
  const money = demoHasPerm(p_org, "view_money");
  const now = Date.now();
  const all = [...demoEvents.values()].filter((e) => e.org_id === p_org && (money || !e.money_gated));
  for (const e of all) if (e.status === "snoozed" && e.snoozed_until && new Date(e.snoozed_until).getTime() <= now) { e.status = "open"; e.snoozed_until = null; }
  const j = (e: DemoEvent) => ({ ...e, can_undo: e.status === "handled_by_ai" && !e.undone_at && new Date(e.created_at).getTime() >= now - 86400_000 });
  const byDue = (a: DemoEvent, b: DemoEvent) => compareVals(a.due_on, b.due_on) || a.created_at.localeCompare(b.created_at);
  const open = (u: string) => all.filter((e) => e.status === "open" && e.urgency === u).sort(byDue).map(j);
  return {
    now: open("now"), today: open("today"), coming_up: open("week"),
    handled: all.filter((e) => (e.status === "open" && e.urgency === "fyi") || (e.status === "handled_by_ai" && new Date(e.created_at).getTime() >= now - 86400_000)).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(j),
  };
}

// ---- RPC dispatcher --------------------------------------------------------

function runRpc(fn: string, args: R = {}): unknown {
  const m = currentMember(args.p_org || ORG);
  switch (fn) {
    case "money_summary": return rpcMoneySummary(args);
    case "sync_attention_events": return rpcSyncAttention(args.p_org, args.p_today);
    case "today_feed": return rpcTodayFeed(args.p_org);
    case "resolve_event": {
      const e = demoEventFor(args.p_id);
      if (!["open", "snoozed"].includes(e.status)) throw new Error("event is not open");
      e.status = "resolved"; e.snoozed_until = null;
      return null;
    }
    case "snooze_event": {
      const e = demoEventFor(args.p_id);
      if (!["open", "snoozed"].includes(e.status)) throw new Error("event is not open");
      e.status = "snoozed"; e.snoozed_until = args.p_until;
      return null;
    }
    case "undo_event": {
      const e = demoEventFor(args.p_id);
      if (e.status !== "handled_by_ai" || e.undone_at) throw new Error("nothing to undo");
      e.status = "resolved"; e.undone_at = new Date().toISOString();
      return e.receipt?.undo ?? null;
    }
    case "set_tax_set_aside": {
      const o = tableRows("organizations").find((x) => x.id === args.p_org);
      if (o) o.tax_set_aside_pct = args.p_pct;
      return args.p_pct;
    }
    case "report_by": return rpcReportBy(args.p_org, args.p_dim, args.p_from, args.p_to);
    case "action_required": return rpcActionRequired(args.p_org, args.p_today);
    case "global_search": return rpcGlobalSearch(args.p_org, args.p_q, args.p_limit ?? 5);

    case "compliance_due": return rpcComplianceDue(args.p_org, args.p_days ?? 30, args.p_today);
    case "save_compliance_item": {
      const d = args.p ?? {};
      if (args.p_id) {
        const cur = tableRows("compliance_items").find((x) => x.id === args.p_id);
        if (cur) Object.assign(cur, { driver_id: d.driver_id || null, asset_id: d.asset_id || null, name: d.name, expires_on: d.expires_on, notes: d.notes || null });
        return args.p_id;
      }
      return insertRow("compliance_items", { org_id: args.p_org, driver_id: d.driver_id || null, asset_id: d.asset_id || null, name: d.name, expires_on: d.expires_on, notes: d.notes || null }).id;
    }
    case "delete_compliance_item":
      DB.compliance_items = tableRows("compliance_items").filter((x) => x.id !== args.p_id);
      return null;

    case "maintenance_due": return rpcMaintenanceDue(args.p_org, args.p_asset, args.p_today);
    case "save_schedule": {
      const d = args.p ?? {};
      if (args.p_id) {
        const cur = tableRows("maintenance_schedules").find((x) => x.id === args.p_id);
        if (cur) Object.assign(cur, d);
        return args.p_id;
      }
      return insertRow("maintenance_schedules", { org_id: args.p_org, ...d, active: d.active ?? true }).id;
    }
    case "delete_schedule":
      DB.maintenance_schedules = tableRows("maintenance_schedules").filter((x) => x.id !== args.p_id);
      return null;
    case "save_work_order": {
      const d = args.p ?? {};
      if (args.p_id) {
        const cur = tableRows("work_orders").find((x) => x.id === args.p_id);
        if (cur) { Object.assign(cur, d); syncDerived("work_orders", cur); }
        return args.p_id;
      }
      return insertRow("work_orders", { org_id: args.p_org, number: nextNumber(args.p_org, "work_order", "WO-"), opened_on: d.opened_on || today(), ...d, status: "open", created_by: m?.id ?? null }).id;
    }
    case "close_work_order": {
      const w = tableRows("work_orders").find((x) => x.id === args.p_id);
      if (!w) throw new Error("work order not found");
      const closedOn = args.p_closed_on || today();
      const odo = args.p_odometer ?? w.odometer_miles ?? null;
      for (const s of tableRows("maintenance_schedules")) {
        if ((w.schedule_ids ?? []).includes(s.id)) {
          s.last_done_on = closedOn;
          if (odo != null) s.last_done_miles = odo;
        }
      }
      if (odo != null) {
        const a = tableRows("assets").find((x) => x.id === w.asset_id);
        if (a) a.odometer_miles = Math.max(Number(a.odometer_miles ?? 0), odo);
      }
      let expId: string | null = null;
      if (args.p_make_expense && Number(w.total_cents) > 0) {
        expId = insertRow("expenses", { org_id: w.org_id, category: "repairs", description: `${w.number}${w.description ? ": " + w.description : ""}`, vendor: w.vendor || null, amount_cents: w.total_cents, spent_on: closedOn, asset_id: w.asset_id, created_by: m?.id ?? null }).id;
      }
      w.status = "closed"; w.closed_on = closedOn; w.odometer_miles = odo; if (expId) w.expense_id = expId;
      return expId;
    }
    case "delete_work_order":
      DB.work_orders = tableRows("work_orders").filter((x) => x.id !== args.p_id);
      return null;

    case "ifta_report": return rpcIftaReport(args.p_org, args.p_quarter, args.p_truck);
    case "log_state_miles":
      return insertRow("load_state_miles", { org_id: args.p_org, load_id: args.p_load || null, truck_id: args.p_truck, state: String(args.p_state).toUpperCase(), miles: args.p_miles, loaded: !!args.p_loaded, source: "manual", traveled_on: args.p_on }).id;
    case "per_diem_summary": return rpcPerDiem(args.p_org, args.p_driver, args.p_from, args.p_to);
    case "set_fuel_settings": {
      const o = tableRows("organizations").find((x) => x.id === args.p_org);
      if (!o) return {};
      const next = { ...(o.settings ?? {}) };
      const fuel = { ...(next.fuel ?? {}) }, pd = { ...(next.per_diem ?? {}) };
      if ("default_discount_cpg" in (args.p ?? {})) fuel.default_discount_cpg = args.p.default_discount_cpg;
      if ("per_diem_rate_cents" in (args.p ?? {})) pd.rate_cents = args.p.per_diem_rate_cents;
      o.settings = { ...next, fuel, per_diem: pd };
      return o.settings;
    }
    case "save_fuel_purchase": {
      const d = args.p ?? {};
      if (args.p_id) {
        const cur = tableRows("fuel_purchases").find((x) => x.id === args.p_id);
        if (cur) Object.assign(cur, d, { state: String(d.state || cur.state).toUpperCase() });
        return args.p_id;
      }
      return insertRow("fuel_purchases", { org_id: args.p_org, ...d, state: String(d.state || "").toUpperCase() }).id;
    }
    case "delete_fuel_purchase":
      DB.fuel_purchases = tableRows("fuel_purchases").filter((x) => x.id !== args.p_id);
      return null;

    case "save_expense": {
      const d = args.p ?? {};
      if (args.p_id) {
        const cur = tableRows("expenses").find((x) => x.id === args.p_id);
        if (cur) Object.assign(cur, d);
        return args.p_id;
      }
      return insertRow("expenses", { org_id: args.p_org, ...d, created_by: m?.id ?? null }).id;
    }
    case "delete_expense":
      DB.expenses = tableRows("expenses").filter((x) => x.id !== args.p_id);
      return null;
    case "recurring_due":
      return tableRows("recurring_expenses").filter((r) => r.org_id === args.p_org && r.active && addDaysStr(r.next_due_on, -(r.remind_days ?? 3)) <= (args.p_on || today())).sort((a, b) => a.next_due_on.localeCompare(b.next_due_on));
    case "log_recurring_expense": {
      const r = tableRows("recurring_expenses").find((x) => x.id === args.p_id);
      if (!r) throw new Error("bill not found");
      const id = insertRow("expenses", { org_id: r.org_id, category: r.category, description: r.description, vendor: r.vendor, amount_cents: args.p_amount ?? r.amount_cents, spent_on: args.p_on || r.next_due_on, asset_id: r.asset_id, driver_id: r.driver_id, created_by: m?.id ?? null }).id;
      const d = new Date(r.next_due_on + "T00:00:00Z");
      if (r.frequency === "weekly") d.setUTCDate(d.getUTCDate() + 7);
      else if (r.frequency === "monthly") d.setUTCMonth(d.getUTCMonth() + 1);
      else if (r.frequency === "quarterly") d.setUTCMonth(d.getUTCMonth() + 3);
      else d.setUTCFullYear(d.getUTCFullYear() + 1);
      r.next_due_on = d.toISOString().slice(0, 10);
      return id;
    }

    case "ar_aging": {
      const t = today();
      const map = new Map<string, R>();
      const ensure = (cid: string) => {
        const c = tableRows("customers").find((x) => x.id === cid);
        const cur = map.get(cid) ?? { customer_id: cid, customer_name: c?.name || "Customer", open_invoices: 0, current_cents: 0, d1_30_cents: 0, d31_60_cents: 0, d61_90_cents: 0, d90_plus_cents: 0, total_cents: 0, daysSum: 0, daysCnt: 0 };
        map.set(cid, cur);
        return cur;
      };
      for (const i of tableRows("invoices").filter((x) => x.org_id === args.p_org)) {
        if (["sent", "partially_paid", "overdue", "draft"].includes(i.status)) {
          const cur = ensure(i.customer_id);
          const bal = Number(i.total_cents ?? 0) - Number(i.paid_cents ?? 0);
          const late = i.due_on ? dayDiff(i.due_on, t) : 0;
          cur.open_invoices += 1;
          cur.total_cents += bal;
          if (late <= 0) cur.current_cents += bal;
          else if (late <= 30) cur.d1_30_cents += bal;
          else if (late <= 60) cur.d31_60_cents += bal;
          else if (late <= 90) cur.d61_90_cents += bal;
          else cur.d90_plus_cents += bal;
        } else if (i.status === "paid" && i.issued_on) {
          const apps = tableRows("payment_applications").filter((pa) => pa.invoice_id === i.id);
          for (const pa of apps) {
            const p = tableRows("payments_received").find((pr) => pr.id === pa.payment_id);
            if (p?.received_on) {
              const cur = ensure(i.customer_id);
              cur.daysSum += Math.max(dayDiff(i.issued_on, p.received_on), 0);
              cur.daysCnt += 1;
            }
          }
        }
      }
      return [...map.values()].map(({ daysSum, daysCnt, ...rest }: R): R => ({ ...rest, avg_days_to_pay: daysCnt ? Math.round((daysSum / daysCnt) * 10) / 10 : null })).sort((a, b) => Number(b.total_cents) - Number(a.total_cents));
    }
    case "create_invoice": {
      const picked = tableRows("loads").filter((l) => (args.p_loads ?? []).includes(l.id));
      if (!picked.length) throw new Error("pick at least one load");
      const cust = tableRows("customers").find((c) => c.id === picked[0].customer_id);
      const iss = today();
      const inv = insertRow("invoices", {
        org_id: args.p_org,
        number: nextNumber(args.p_org, "invoice", "MF-"),
        customer_id: cust?.id ?? null,
        status: "draft",
        issued_on: iss,
        due_on: addDaysStr(iss, cust?.payment_terms_days ?? 30),
        factored_with_id: args.p_factor || null,
        notes: args.p_notes || null,
      });
      let sub = 0;
      for (const l of picked) {
        insertRow("invoice_lines", { org_id: args.p_org, invoice_id: inv.id, load_id: l.id, description: `Linehaul · load ${l.load_number}${l.customer_ref ? " · ref " + l.customer_ref : ""}`, quantity: 1, unit_cents: l.linehaul_cents, amount_cents: l.linehaul_cents });
        sub += Number(l.linehaul_cents ?? 0);
        if (l.fuel_surcharge_cents) {
          insertRow("invoice_lines", { org_id: args.p_org, invoice_id: inv.id, load_id: l.id, description: `Fuel surcharge · load ${l.load_number}`, quantity: 1, unit_cents: l.fuel_surcharge_cents, amount_cents: l.fuel_surcharge_cents });
          sub += Number(l.fuel_surcharge_cents);
        }
        for (const lc of tableRows("load_charges").filter((c) => c.load_id === l.id && c.party === "customer")) {
          const ct = tableRows("charge_types").find((t) => t.id === lc.charge_type_id);
          insertRow("invoice_lines", { org_id: args.p_org, invoice_id: inv.id, load_id: l.id, load_charge_id: lc.id, description: `${ct?.name || lc.note || "Accessorial"} · load ${l.load_number}`, quantity: lc.quantity, unit_cents: lc.unit_rate_cents, amount_cents: lc.amount_cents });
          sub += Number(lc.amount_cents ?? 0);
        }
        l.billing_status = args.p_factor ? "factored" : "invoiced";
      }
      inv.subtotal_cents = sub;
      syncDerived("invoices", inv);
      return inv.id;
    }
    case "record_payment": {
      const p = insertRow("payments_received", {
        org_id: args.p_org,
        customer_id: args.p_customer,
        received_on: args.p_received_on || today(),
        method: args.p_method,
        reference: args.p_reference || null,
        gross_cents: args.p_gross,
        fee_cents: args.p_fee ?? 0,
        reserve_cents: args.p_reserve ?? 0,
        notes: args.p_notes || null,
      });
      for (const a of args.p_apps ?? []) {
        insertRow("payment_applications", { payment_id: p.id, invoice_id: a.invoice_id, org_id: args.p_org, amount_cents: a.amount_cents, short_pay_reason: a.short_pay_reason || null });
        settleInvoice(a.invoice_id);
      }
      return p.id;
    }
    case "delete_payment": {
      const apps = tableRows("payment_applications").filter((pa) => pa.payment_id === args.p_payment);
      const invIds = [...new Set(apps.map((a) => a.invoice_id))];
      DB.payment_applications = tableRows("payment_applications").filter((pa) => pa.payment_id !== args.p_payment);
      DB.payments_received = tableRows("payments_received").filter((p) => p.id !== args.p_payment);
      invIds.forEach(settleInvoice);
      return null;
    }
    case "void_invoice": {
      const inv = tableRows("invoices").find((x) => x.id === args.p_invoice);
      if (!inv) return null;
      const loadIds = new Set(tableRows("invoice_lines").filter((l) => l.invoice_id === inv.id && l.load_id).map((l) => l.load_id));
      DB.invoice_lines = tableRows("invoice_lines").filter((l) => l.invoice_id !== inv.id);
      inv.status = "void";
      inv.subtotal_cents = 0;
      syncDerived("invoices", inv);
      for (const l of tableRows("loads")) if (loadIds.has(l.id)) l.billing_status = "ready";
      return null;
    }

    case "pay_pending": return rpcPayPending(args.p_org, args.p_end || today());
    case "build_settlement": return rpcBuildSettlement(args.p_org, args.p_driver, args.p_start, args.p_end, args.p_notes, args.p_supersedes);
    case "build_commission_settlement": {
      const mb = tableRows("members").find((x) => x.id === args.p_member && x.org_id === args.p_org);
      if (!mb?.pay_profile_id) throw new Error("give this person a pay profile first");
      const weeks = Math.max(1, Math.round((dayDiff(args.p_start, args.p_end) + 1) / 7));
      const st = insertRow("settlements", { org_id: args.p_org, number: nextNumber(args.p_org, "settlement", "S-"), period_start: args.p_start, period_end: args.p_end, member_id: args.p_member, status: "draft", notes: args.p_notes || null, supersedes_id: args.p_supersedes || null });
      for (const r of tableRows("pay_rules").filter((x) => x.pay_profile_id === mb.pay_profile_id)) {
        if (r.kind === "weekly_flat" && Number(r.rate_cents) > 0) {
          insertRow("settlement_lines", { org_id: args.p_org, settlement_id: st.id, direction: "earning", description: "Weekly salary", pay_rule_id: r.id, quantity: weeks, unit_rate_cents: r.rate_cents, amount_cents: Math.round(weeks * Number(r.rate_cents)), calc_trace: { text: `${weeks} wk × ${formatUsdPlain(Number(r.rate_cents))}` } });
        } else if (r.kind === "commission_pct") {
          for (const l of tableRows("loads").filter((x) => x.org_id === args.p_org && x.dispatcher_id === args.p_member && ["delivered", "completed", "tonu"].includes(x.status) && deliveredOn(x.id) <= args.p_end)) {
            const base = r.pct_basis === "linehaul" ? Number(l.linehaul_cents) : loadRevenueCents(l);
            const amt = Math.round(base * Number(r.pct ?? 0));
            if (amt > 0) insertRow("settlement_lines", { org_id: args.p_org, settlement_id: st.id, direction: "earning", description: `Load ${l.load_number} · Commission`, load_id: l.id, pay_rule_id: r.id, amount_cents: amt, calc_trace: { text: `${Math.round(Number(r.pct) * 100)}% of ${formatUsdPlain(base)}` } });
          }
        }
      }
      recalcSettlement(st.id);
      return st.id;
    }
    case "set_line_dispute": {
      const ln = tableRows("settlement_lines").find((x) => x.id === args.p_line);
      if (ln) { ln.disputed = !!args.p_disputed; ln.dispute_note = args.p_note || null; }
      return null;
    }
    case "remove_settlement_line": {
      const ln = tableRows("settlement_lines").find((x) => x.id === args.p_line);
      if (!ln) return null;
      if (ln.expense_id) { const e = tableRows("expenses").find((x) => x.id === ln.expense_id); if (e) e.settled_line_id = null; }
      DB.settlement_lines = tableRows("settlement_lines").filter((x) => x.id !== args.p_line);
      recalcSettlement(ln.settlement_id);
      return null;
    }
    case "add_settlement_line": {
      const st = tableRows("settlements").find((x) => x.id === args.p_settlement);
      if (!st) throw new Error("settlement not found");
      const ln = insertRow("settlement_lines", { org_id: st.org_id, settlement_id: st.id, direction: args.p_direction, description: args.p_description, deduction_kind: args.p_kind || null, quantity: 1, unit_rate_cents: args.p_amount_cents, amount_cents: args.p_amount_cents });
      recalcSettlement(st.id);
      return ln.id;
    }
    case "approve_settlement": {
      const st = tableRows("settlements").find((x) => x.id === args.p_id);
      if (st) { st.status = "approved"; st.approved_by = m?.user_id ?? USER_ID; st.approved_at = new Date().toISOString(); }
      return null;
    }
    case "delete_settlement": {
      const lineIds = new Set(tableRows("settlement_lines").filter((l) => l.settlement_id === args.p_id).map((l) => l.id));
      for (const e of tableRows("expenses")) if (lineIds.has(e.settled_line_id)) e.settled_line_id = null;
      for (const f of tableRows("fuel_purchases")) if (lineIds.has(f.settled_line_id)) f.settled_line_id = null;
      DB.settlement_lines = tableRows("settlement_lines").filter((l) => l.settlement_id !== args.p_id);
      DB.settlements = tableRows("settlements").filter((s) => s.id !== args.p_id);
      return null;
    }
    case "pay_settlement": {
      const st = tableRows("settlements").find((x) => x.id === args.p_id);
      if (st) { st.status = "paid"; st.payment_method = args.p_method; st.payment_ref = args.p_ref || null; st.paid_at = args.p_paid_on ? `${args.p_paid_on}T12:00:00Z` : new Date().toISOString(); }
      return null;
    }
    case "void_settlement": {
      const st = tableRows("settlements").find((x) => x.id === args.p_id);
      if (!st) return null;
      st.status = "void";
      const lineIds = new Set(tableRows("settlement_lines").filter((l) => l.settlement_id === st.id).map((l) => l.id));
      for (const e of tableRows("expenses")) if (lineIds.has(e.settled_line_id)) e.settled_line_id = null;
      for (const f of tableRows("fuel_purchases")) if (lineIds.has(f.settled_line_id)) f.settled_line_id = null;
      if (args.p_reissue) {
        const newId = (st.driver_id
          ? rpcBuildSettlement(st.org_id, st.driver_id, st.period_start, st.period_end, args.p_reason || st.notes, st.id)
          : runRpc("build_commission_settlement", { p_org: st.org_id, p_member: st.member_id, p_start: st.period_start, p_end: st.period_end, p_notes: args.p_reason || st.notes, p_supersedes: st.id })) as string;
        const base = String(st.number || "S-500").replace(/-R\d+$/, "");
        const prevRev = Number((String(st.number || "").match(/-R(\d+)$/) ?? [])[1] ?? 0);
        const nextSt = tableRows("settlements").find((x) => x.id === newId);
        if (nextSt) { nextSt.number = `${base}-R${prevRev + 1}`; nextSt.replaces_id = st.id; }
        return newId;
      }
      return null;
    }

    case "driver_conflicts": {
      const myStops = tableRows("load_stops").filter((s) => s.load_id === args.p_load);
      const tA = myStops.map((s) => s.appt_start || s.appt_end).filter(Boolean).sort()[0];
      const tB = myStops.map((s) => s.appt_end || s.appt_start).filter(Boolean).sort().pop();
      if (!tA || !tB) return [];
      const out: R[] = [];
      for (const ld of tableRows("load_drivers").filter((x) => x.driver_id === args.p_driver && x.load_id !== args.p_load && !x.rejected_at)) {
        const l = tableRows("loads").find((x) => x.id === ld.load_id && !["delivered", "completed", "cancelled", "tonu"].includes(x.status));
        if (!l) continue;
        const stops = tableRows("load_stops").filter((s) => s.load_id === l.id);
        const a = stops.map((s) => s.appt_start || s.appt_end).filter(Boolean).sort()[0];
        const b = stops.map((s) => s.appt_end || s.appt_start).filter(Boolean).sort().pop();
        if (a && b && a <= tB && b >= tA) out.push({ load_id: l.id, load_number: l.load_number, first_appt: a, last_appt: b });
      }
      return out;
    }
    case "create_load": {
      const d = args.p_data ?? {};
      const stops = d.stops ?? [];
      if (!stops.some((s: R) => s.type === "pickup") || !stops.some((s: R) => s.type === "delivery")) throw new Error("need at least one pickup and one delivery stop");
      const mode = d.carrier_id ? "brokered" : d.dispatch_mode || "fleet";
      const l = insertRow("loads", {
        org_id: args.p_org, load_number: nextNumber(args.p_org, "load", "L-"),
        customer_id: d.customer_id || null, customer_ref: d.customer_ref || null, po_numbers: d.po_numbers ?? [], status: d.carrier_id ? "assigned" : "booked",
        equipment_type: d.equipment_type || null, rate_basis: d.rate_basis || "flat", rate_quantity: d.rate_quantity ?? null,
        linehaul_cents: d.linehaul_cents ?? 0, fuel_surcharge_cents: d.fuel_surcharge_cents ?? 0,
        income_source: d.income_source || "broker", commodity: d.commodity || null, weight_lbs: d.weight_lbs ?? null,
        pieces: d.pieces ?? null, pallets: d.pallets ?? null, temp_min_f: d.temp_min_f ?? null, temp_max_f: d.temp_max_f ?? null,
        hazmat: !!d.hazmat, loaded_miles: d.loaded_miles ?? null, empty_miles: d.empty_miles ?? null,
        notes: d.notes || null, driver_notes: d.driver_notes || null, truck_id: d.truck_id || null, trailer_id: d.trailer_id || null,
        dispatch_mode: mode, carrier_id: d.carrier_id || null,
        carrier_rate_cents: Number(d.carrier_rate_cents ?? 0),
        carrier_fsc_cents: Number(d.carrier_fsc_cents ?? 0),
        carrier_accessorial_cents: Number(d.carrier_accessorial_cents ?? 0),
        source: "manual", created_by: m?.id ?? null, dispatcher_id: m?.id ?? null,
      });
      stops.forEach((s: R, i: number) => insertRow("load_stops", { org_id: args.p_org, load_id: l.id, seq: i + 1, ...s }));
      for (const c of d.charges ?? []) {
        const ct = tableRows("charge_types").find((t) => t.org_id === args.p_org && t.code === String(c.code || "").toUpperCase());
        insertRow("load_charges", { org_id: args.p_org, load_id: l.id, charge_type_id: ct?.id ?? null, party: "customer", quantity: c.quantity ?? 1, unit_rate_cents: c.unit_rate_cents ?? c.amount_cents ?? 0, amount_cents: c.amount_cents ?? 0, note: c.description || null });
      }
      return l.id;
    }
    case "assign_carrier_to_load": {
      const l = tableRows("loads").find((x) => x.id === args.p_load && x.org_id === args.p_org);
      const car = tableRows("carriers").find((c) => c.id === args.p_carrier && c.org_id === args.p_org && !c.archived_at);
      if (!l) throw new Error("load not in org");
      if (!car) throw new Error("carrier not in org");
      if (car.authority_status === "out_of_service" || car.onboarding_status === "suspended") throw new Error(`carrier ${car.name} is suspended or out of service`);
      if (tableRows("load_drivers").some((ld) => ld.load_id === l.id && !ld.rejected_at)) throw new Error("unassign fleet driver before brokering load to a carrier");
      l.dispatch_mode = "brokered";
      l.carrier_id = car.id;
      l.carrier_rate_cents = Number(args.p_rate_cents ?? 0);
      l.carrier_fsc_cents = Number(args.p_fsc_cents ?? 0);
      l.carrier_accessorial_cents = Number(args.p_acc_cents ?? 0);
      l.truck_id = null;
      l.trailer_id = null;
      if (["draft", "booked"].includes(l.status)) l.status = "assigned";
      if (l.carrier_pay_status !== "paid") l.carrier_pay_status = ["delivered", "completed"].includes(l.status) ? "ready" : "unpaid";
      l.updated_at = new Date().toISOString();
      return { load_id: l.id, carrier_id: car.id, carrier_total_cents: l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents };
    }
    case "release_carrier_from_load": {
      const l = tableRows("loads").find((x) => x.id === args.p_load && x.org_id === args.p_org);
      if (!l) throw new Error("load not in org");
      if (l.carrier_pay_status === "paid") throw new Error("cannot remove carrier after carrier payment is recorded");
      l.dispatch_mode = "fleet";
      l.carrier_id = null;
      l.carrier_rate_cents = 0;
      l.carrier_fsc_cents = 0;
      l.carrier_accessorial_cents = 0;
      l.carrier_pay_status = "unpaid";
      l.carrier_ratecon_sent_at = null;
      if (l.status === "assigned") l.status = "booked";
      l.updated_at = new Date().toISOString();
      return null;
    }
    case "mark_carrier_ratecon_sent": {
      const l = tableRows("loads").find((x) => x.id === args.p_load && x.org_id === args.p_org && x.dispatch_mode === "brokered" && x.carrier_id);
      if (!l) throw new Error("brokered load with carrier not found");
      l.carrier_ratecon_sent_at = new Date().toISOString();
      l.updated_at = l.carrier_ratecon_sent_at;
      return l.carrier_ratecon_sent_at;
    }
    case "record_carrier_payment": {
      const l = tableRows("loads").find((x) => x.id === args.p_load && x.org_id === args.p_org && x.dispatch_mode === "brokered" && x.carrier_id);
      if (!l) throw new Error("brokered load with carrier not found");
      if (l.carrier_pay_status === "paid") throw new Error("carrier already paid for this load");
      const car = tableRows("carriers").find((c) => c.id === l.carrier_id);
      const gross = Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0);
      const fee = args.p_quickpay && Number(car?.quickpay_fee_pct ?? 0) > 0 ? Math.round(gross * Number(car?.quickpay_fee_pct ?? 0)) : 0;
      l.carrier_pay_status = "paid";
      l.carrier_paid_at = new Date().toISOString();
      l.carrier_pay_method = args.p_method || "ach";
      l.carrier_pay_ref = args.p_ref || null;
      if (args.p_invoice_number) l.carrier_invoice_number = args.p_invoice_number;
      l.updated_at = l.carrier_paid_at;
      return { load_id: l.id, gross_cents: gross, fee_cents: fee, net_cents: gross - fee };
    }
    case "brokerage_summary": {
      const moneyOk = demoHasPerm(args.p_org, "view_money");
      const pFrom = args.p_from || "2000-01-01";
      const pTo = args.p_to || "2099-12-31";
      const base = tableRows("loads").filter((l) => l.org_id === args.p_org && !["draft", "cancelled"].includes(l.status) && (l.earned_on || localDayOfTs(l.created_at)) >= pFrom && (l.earned_on || localDayOfTs(l.created_at)) <= pTo);
      const brk = base.filter((l) => l.dispatch_mode === "brokered");
      const brkRev = brk.reduce((s, l) => s + loadRevenueCents(l), 0);
      const brkPay = brk.reduce((s, l) => s + Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0), 0);
      const margin = brkRev - brkPay;
      const byCar = new Map<string, { carrier_id: string; name: string; mc_number: string | null; loads: number; carrier_pay_cents: number | null; revenue_cents: number | null; margin_cents: number | null }>();
      for (const l of brk) {
        if (!l.carrier_id) continue;
        const c = tableRows("carriers").find((x) => x.id === l.carrier_id);
        const rev = loadRevenueCents(l);
        const pay = Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0);
        const cur = byCar.get(l.carrier_id) ?? { carrier_id: l.carrier_id, name: c?.name ?? "Carrier", mc_number: c?.mc_number ?? null, loads: 0, carrier_pay_cents: 0, revenue_cents: 0, margin_cents: 0 };
        cur.loads += 1;
        cur.carrier_pay_cents = (cur.carrier_pay_cents ?? 0) + pay;
        cur.revenue_cents = (cur.revenue_cents ?? 0) + rev;
        cur.margin_cents = (cur.margin_cents ?? 0) + (rev - pay);
        byCar.set(l.carrier_id, cur);
      }
      const topCarriers = [...byCar.values()]
        .sort((a, b) => ((b.margin_cents ?? 0) - (a.margin_cents ?? 0)) || (b.loads - a.loads))
        .slice(0, 10)
        .map((c) => moneyOk ? c : { ...c, carrier_pay_cents: null, revenue_cents: null, margin_cents: null });
      const unpaid = moneyOk
        ? tableRows("loads").filter((l) => l.org_id === args.p_org && l.dispatch_mode === "brokered" && ["delivered", "completed", "tonu"].includes(l.status) && ["unpaid", "ready", "scheduled"].includes(l.carrier_pay_status)).map((l) => {
            const c = tableRows("carriers").find((x) => x.id === l.carrier_id);
            const carTot = Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0);
            return { load_id: l.id, load_number: l.load_number, status: l.status, carrier_id: l.carrier_id, carrier_name: c?.name ?? "Carrier", quickpay_enabled: !!c?.quickpay_enabled, quickpay_fee_pct: c?.quickpay_fee_pct ?? null, carrier_pay_status: l.carrier_pay_status, carrier_total_cents: carTot, customer_total_cents: loadRevenueCents(l) };
          })
        : [];
      return {
        total_loads: base.length, brokered_loads: brk.length, fleet_loads: base.length - brk.length,
        brokered_revenue_cents: moneyOk ? brkRev : null,
        carrier_pay_cents: moneyOk ? brkPay : null,
        margin_cents: moneyOk ? margin : null,
        margin_pct: moneyOk && brkRev > 0 ? Math.round((margin / brkRev) * 10000) / 10000 : null,
        top_carriers: topCarriers,
        unpaid_carrier_loads: unpaid,
      };
    }
    case "onboard_owner_operator": {
      const d = args.p_data ?? {};
      const first = String(d.first_name ?? "").trim(), last = String(d.last_name ?? "").trim();
      if (!first || !last) throw new Error("first and last name are required");
      const split = Number(d.split_pct ?? 0.88);
      let ppId = d.pay_profile_id || null;
      if (!ppId) {
        const existing = tableRows("pay_profiles").find((pp) => pp.org_id === args.p_org && pp.applies_to === "owner" && tableRows("pay_rules").some((pr) => pr.pay_profile_id === pp.id && pr.kind === "revenue_pct" && Math.abs(Number(pr.pct ?? 0) - split) < 0.0001));
        if (existing) ppId = existing.id;
        else {
          const pp = insertRow("pay_profiles", { org_id: args.p_org, name: `Owner-operator ${Math.round(split * 100)}%`, applies_to: "owner" });
          insertRow("pay_rules", { org_id: args.p_org, pay_profile_id: pp.id, kind: "revenue_pct", pct: split, pct_basis: d.pct_basis || "gross", effective_from: today() });
          ppId = pp.id;
        }
      }
      const drv = insertRow("drivers", {
        org_id: args.p_org, first_name: first, last_name: last, email: d.email || null, phone: d.phone || null,
        employment_type: d.employment_type || "owner_operator", cdl_number: d.cdl_number || null, cdl_state: d.cdl_state || null,
        cdl_class: d.cdl_class || "A", cdl_expires_on: d.cdl_expires_on || null, medical_expires_on: d.medical_expires_on || null,
        pay_profile_id: ppId, preferred_language: d.preferred_language || "en", hire_date: d.hire_date || today(), notes: d.notes || null,
      });
      let truckId: string | null = null;
      if (d.truck?.unit_number?.trim()) {
        const trk = insertRow("assets", {
          org_id: args.p_org, kind: "truck", unit_number: d.truck.unit_number.trim(),
          make: d.truck.make || null, model: d.truck.model || null, year: d.truck.year ? Number(d.truck.year) : null,
          vin: d.truck.vin || null, plate: d.truck.plate || null, plate_state: d.truck.plate_state || null,
          insurance_policy: d.truck.insurance_policy || null, insurance_expires_on: d.truck.insurance_expires_on || null,
          registration_expires_on: d.truck.registration_expires_on || null, owner_driver_id: drv.id, owner_pay_profile_id: ppId,
        });
        truckId = trk.id;
        insertRow("asset_assignments", { org_id: args.p_org, truck_id: trk.id, driver_id: drv.id, role: "primary", starts_on: today() });
      }
      if (d.seed_deductions !== false) runRpc("seed_starter_deductions", { p_org: args.p_org, p_driver: drv.id, p_package: d.employment_type === "company_driver" ? "company_driver_standard" : "owner_op_standard" });
      let invite: unknown = null;
      if (d.create_invite) invite = runRpc("create_invite", { p_org: args.p_org, p_email: d.email || null, p_role: "driver", p_driver: drv.id });
      return { driver_id: drv.id, truck_id: truckId, pay_profile_id: ppId, invite };
    }
    case "save_load_stops": {
      const l = tableRows("loads").find((x) => x.id === args.p_load);
      if (!l) throw new Error("load not found");
      const incoming = args.p_stops ?? [];
      const keepIds = new Set(incoming.map((s: R) => s.id).filter(Boolean));
      DB.load_stops = tableRows("load_stops").filter((s) => s.load_id !== l.id || keepIds.has(s.id));
      incoming.forEach((s: R, i: number) => {
        if (s.id) {
          const ex = tableRows("load_stops").find((x) => x.id === s.id);
          if (ex) Object.assign(ex, { ...s, seq: i + 1 });
        } else {
          insertRow("load_stops", { org_id: l.org_id, load_id: l.id, seq: i + 1, ...s });
        }
      });
      l.updated_at = new Date().toISOString();
      return null;
    }

    case "queue_document":
    case "driver_queue_receipt": {
      const drvId = fn === "driver_queue_receipt" ? currentDriverId() : null;
      const doc = insertRow("documents", { org_id: args.p_org, type: args.p_kind, storage_path: args.p_storage_path, file_name: args.p_file_name, mime_type: args.p_mime, size_bytes: args.p_size, sha256: args.p_sha256, driver_id: drvId, visible_to_driver: fn === "driver_queue_receipt", source: fn === "driver_queue_receipt" ? "driver_app" : "upload", uploaded_by: m?.id ?? null });
      const cust = tableRows("customers").find((c) => c.org_id === args.p_org && c.is_broker);
      const t1 = tableRows("assets").find((a) => a.org_id === args.p_org && a.kind === "truck" && !a.archived_at);
      const d1 = tableRows("drivers").find((d) => d.org_id === args.p_org && !d.archived_at);
      const demoRes = args.p_kind === "relay_statement"
        ? { period_start: addDaysStr(today(), -6), period_end: today(), trips: [{ trip_id: "T-RL90218", date: today(), origin: "Indianapolis, IN", destination: "Louisville, KY", miles: 118, linehaul_cents: 64000, fuel_surcharge_cents: 0 }] }
        : args.p_kind === "fuel_receipt"
          ? { purchased_at: new Date().toISOString(), vendor: "Love's Travel Stop #312", city: "Terre Haute", state: "IN", unit_number: t1?.unit_number || "101", truck_id: t1?.id ?? null, driver_id: drvId || d1?.id || null, gallons: 94.5, reefer_gallons: 0, def_gallons: 4.0, total_cents: 36280, discount_cents: 1200, odometer: t1?.odometer_miles ? Number(t1.odometer_miles) + 210 : 413100, card_provider: "efs" }
          : args.p_kind === "fuel_statement"
            ? { provider: "EFS", period_start: addDaysStr(today(), -6), period_end: today(), total_cents: 74210, rows: [
                { purchased_at: addDaysStr(today(), -2) + "T14:20:00Z", vendor: "Pilot #248", city: "Louisville", state: "KY", unit_number: t1?.unit_number || "101", truck_id: t1?.id ?? null, gallons: 110.2, total_cents: 41890, discount_cents: 1400 },
                { purchased_at: addDaysStr(today(), -1) + "T10:05:00Z", vendor: "TA Travel Center", city: "Nashville", state: "TN", unit_number: t1?.unit_number || "101", truck_id: t1?.id ?? null, gallons: 85.4, total_cents: 32320, discount_cents: 950 },
              ] }
            : args.p_kind === "expense_receipt"
              ? { spent_on: today(), vendor: "Capstone Logistics", category: "lumper", description: "Unloading pallet breakdown", total_cents: 18500, payment_method: "efs", asset_id: t1?.id ?? null, driver_id: drvId || d1?.id || null, driver_paid: false }
              : args.p_kind === "shop_invoice"
                ? { date: today(), vendor: "Midwest Diesel Service", invoice_number: "MD-4410", unit_number: t1?.unit_number || "101", asset_id: t1?.id ?? null, odometer_miles: t1?.odometer_miles ? Number(t1.odometer_miles) + 180 : null, description: "PM-A oil service & fuel filter replacement", labor_cents: 24500, parts_cents: 31800, other_cents: 2200, total_cents: 58500 }
                : args.p_kind === "compliance_doc"
                  ? { doc_kind: "medical_card", name: "DOT Medical Examiner Certificate", subject_name: d1 ? `${d1.first_name} ${d1.last_name}` : "Driver", driver_id: drvId || d1?.id || null, identifier: "MED-88412", state: "IN", issued_on: today(), expires_on: addDaysStr(today(), 730) }
                  : args.p_kind === "factoring_remittance"
                    ? { received_on: today(), factoring_company: "Keystone Factoring", reference: "WIRE-" + Math.floor(10000 + Math.random() * 89999), gross_cents: 185000, fee_cents: 4625, reserve_cents: 9250, net_paid_cents: 171125, applications: [] }
                    : {
                        customer: { name: cust?.name || "Summit Logistics", mc_number: cust?.mc_number || "MC-664201" },
                        customer_ref: "RC-" + Math.floor(100000 + Math.random() * 899999),
                        equipment_type: "dry_van", rate_basis: "flat", linehaul_cents: 168000, fuel_surcharge_cents: 18500, total_rate_cents: 186500,
                        commodity: "Packaged food", weight_lbs: 36400, loaded_miles: 410,
                        stops: [
                          { type: "pickup", name: "Midwest Food Hub", address: { city: "Indianapolis", state: "IN", zip: "46241" }, appt_start: new Date(Date.now() + 86400000).toISOString() },
                          { type: "delivery", name: "Central Grocer DC", address: { city: "Nashville", state: "TN", zip: "37211" }, appt_start: new Date(Date.now() + 2 * 86400000).toISOString() },
                        ],
                        charges: [],
                      };
      return insertRow("document_extractions", { org_id: args.p_org, document_id: doc.id, kind: args.p_kind, status: "needs_review", model: "claude-opus-5-5", matched_customer_id: cust?.id ?? null, warnings: [], field_confidence: { total_cents: 0.96, linehaul_cents: 0.96, expires_on: 0.92 }, result: demoRes }).id;
    }
    case "create_load_from_extraction": {
      const ex = tableRows("document_extractions").find((x) => x.id === args.p_extraction);
      if (!ex) throw new Error("extraction not found");
      const r = args.p_result ?? {};
      let cid = r.customer?.id ?? null;
      if (!cid && r.customer?.name) {
        const hit = tableRows("customers").find((c) => c.org_id === ex.org_id && c.name.toLowerCase() === r.customer.name.toLowerCase());
        cid = hit ? hit.id : insertRow("customers", { org_id: ex.org_id, name: r.customer.name, mc_number: r.customer.mc_number || null, billing_email: r.customer.billing_email || null, phone: r.customer.phone || null, address: r.customer.address || null }).id;
      }
      const loadId = runRpc("create_load", { p_org: ex.org_id, p_data: { ...r, customer_id: cid } }) as string;
      const doc = tableRows("documents").find((d) => d.id === ex.document_id);
      if (doc) { doc.load_id = loadId; doc.type = "rate_con"; }
      ex.status = "accepted"; ex.created_load_id = loadId; ex.matched_customer_id = cid; ex.reviewed_at = new Date().toISOString();
      return loadId;
    }
    case "create_loads_from_statement": {
      const ex = tableRows("document_extractions").find((x) => x.id === args.p_extraction);
      if (!ex) throw new Error("extraction not found");
      const r = args.p_result ?? {};
      let cust = tableRows("customers").find((c) => c.org_id === ex.org_id && c.name.toLowerCase() === "amazon relay" && !c.archived_at);
      if (!cust) cust = insertRow("customers", { org_id: ex.org_id, name: "Amazon Relay", is_broker: false, payment_terms_days: 7 });
      const trucks = tableRows("assets").filter((a) => a.org_id === ex.org_id && a.kind === "truck" && !a.archived_at);
      const sole = trucks.length === 1 ? trucks[0].id : null;
      let created = 0, skipped = 0, money_in_cents = 0;
      for (const t of r.trips ?? []) {
        if (tableRows("loads").some((l) => l.org_id === ex.org_id && l.income_source === "relay" && l.customer_ref === t.trip_id)) { skipped++; continue; }
        const l = insertRow("loads", { org_id: ex.org_id, load_number: nextNumber(ex.org_id, "load", "L-"), customer_id: cust.id, customer_ref: t.trip_id, status: "completed", billing_status: "paid", truck_id: sole, income_source: "relay", earned_on: t.date || r.period_end, linehaul_cents: t.linehaul_cents, fuel_surcharge_cents: t.fuel_surcharge_cents ?? 0, loaded_miles: t.miles ?? null, required_docs: [], source: "import" });
        if (t.origin) insertRow("load_stops", { org_id: ex.org_id, load_id: l.id, seq: 1, type: "pickup", name: t.origin });
        if (t.destination) insertRow("load_stops", { org_id: ex.org_id, load_id: l.id, seq: 2, type: "delivery", name: t.destination });
        created++;
        money_in_cents += Number(t.linehaul_cents ?? 0) + Number(t.fuel_surcharge_cents ?? 0) + Number(t.other_cents ?? 0);
      }
      ex.status = "accepted"; ex.reviewed_at = new Date().toISOString();
      return { created, skipped, money_in_cents };
    }
    case "reject_extraction": {
      const ex = tableRows("document_extractions").find((x) => x.id === args.p_extraction);
      if (ex) { ex.status = "rejected"; ex.error = args.p_reason || null; ex.reviewed_at = new Date().toISOString(); }
      return null;
    }

    case "import_drivers": {
      let inserted = 0, skipped = 0;
      for (const r of args.p_rows ?? []) {
        if (tableRows("drivers").some((d) => d.org_id === args.p_org && ((r.email && d.email?.toLowerCase() === r.email.toLowerCase()) || (r.cdl_number && d.cdl_number?.toUpperCase() === r.cdl_number.toUpperCase())))) { skipped++; continue; }
        insertRow("drivers", { org_id: args.p_org, ...r }); inserted++;
      }
      return { inserted, skipped, errors: [] };
    }
    case "import_assets": {
      let inserted = 0, skipped = 0;
      for (const r of args.p_rows ?? []) {
        if (tableRows("assets").some((a) => a.org_id === args.p_org && a.kind === r.kind && a.unit_number === r.unit_number)) { skipped++; continue; }
        insertRow("assets", { org_id: args.p_org, ...r }); inserted++;
      }
      return { inserted, skipped, errors: [] };
    }
    case "import_loads": {
      let inserted = 0, skipped = 0;
      for (const r of args.p_rows ?? []) {
        let cust = r.customer ? tableRows("customers").find((c) => c.org_id === args.p_org && c.name.toLowerCase() === r.customer.toLowerCase() && !c.archived_at) : null;
        if (r.customer && !cust) cust = insertRow("customers", { org_id: args.p_org, name: r.customer, is_broker: true });
        if (r.customer_ref && tableRows("loads").some((l) => l.org_id === args.p_org && l.customer_ref === r.customer_ref && l.customer_id === (cust?.id ?? null))) { skipped++; continue; }
        const l = insertRow("loads", { org_id: args.p_org, load_number: nextNumber(args.p_org, "load", "L-"), customer_id: cust?.id ?? null, customer_ref: r.customer_ref || null, status: r.delivered_on ? "completed" : "booked", earned_on: r.delivered_on || null, linehaul_cents: r.linehaul_cents, loaded_miles: r.miles ?? null, source: "import" });
        insertRow("load_stops", { org_id: args.p_org, load_id: l.id, seq: 1, type: "pickup", address: { city: r.pickup_city, state: r.pickup_state || "" } });
        insertRow("load_stops", { org_id: args.p_org, load_id: l.id, seq: 2, type: "delivery", address: { city: r.delivery_city, state: r.delivery_state || "" } });
        inserted++;
      }
      return { inserted, skipped, errors: [] };
    }
    case "import_fuel_rows": {
      let inserted = 0, duplicates = 0, spent_cents = 0, i = 0;
      const invalid: { row: number; reason: string }[] = [];
      const trucks = tableRows("assets").filter((a) => a.org_id === args.p_org && a.kind === "truck" && !a.archived_at);
      const sole = args.p_truck || (trucks.length === 1 ? trucks[0].id : null);
      for (const r of args.p_rows ?? []) {
        i++;
        const truck = (r.unit && trucks.find((t) => t.unit_number.toLowerCase() === String(r.unit).trim().toLowerCase())?.id) || sole;
        if (!truck) { invalid.push({ row: i, reason: "no truck matches this row" }); continue; }
        const txn = r.txn_id || `auto-${r.purchased_at}-${r.state}-${r.total_cents}-${truck}`;
        if (tableRows("fuel_purchases").some((f) => f.org_id === args.p_org && f.card_provider === args.p_provider && f.card_txn_id === txn)) { duplicates++; continue; }
        insertRow("fuel_purchases", { org_id: args.p_org, truck_id: truck, purchased_at: r.purchased_at, state: String(r.state).toUpperCase(), city: r.city || null, vendor: r.vendor || null, gallons: r.gallons, def_gallons: r.def_gallons ?? 0, reefer_gallons: r.reefer_gallons ?? 0, total_cents: r.total_cents, discount_cents: r.discount_cents ?? 0, odometer: r.odometer ?? null, source: "fuel_card_import", card_provider: args.p_provider, card_txn_id: txn });
        inserted++;
        spent_cents += Number(r.total_cents) - Number(r.discount_cents ?? 0);
      }
      return { inserted, duplicates, invalid, spent_cents };
    }

    case "fleet_positions": return rpcFleetPositions(args.p_org);
    case "load_track": {
      const stops = tableRows("load_stops").filter((s) => s.load_id === args.p_load).sort((a, b) => a.seq - b.seq).map((s) => {
        const lo = s.location_id ? tableRows("locations").find((x) => x.id === s.location_id) : null;
        return { seq: s.seq, type: s.type, name: s.name, city: s.address?.city ?? null, state: s.address?.state ?? null, lat: s.lat ?? lo?.lat ?? null, lng: s.lng ?? lo?.lng ?? null, appt_start: s.appt_start ?? null, arrived_at: s.arrived_at ?? null, departed_at: s.departed_at ?? null };
      });
      const pings = PINGS.filter((p) => p.load_id === args.p_load).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at)).map((p) => [p.lat, p.lng, p.recorded_at]);
      return { stops, pings };
    }
    case "create_tracking_link": {
      const token = uid().replace(/-/g, "") + uid().replace(/-/g, "");
      const expires_at = new Date(Date.now() + (args.p_days ?? 7) * 86400000).toISOString();
      const rec = insertRow("tracking_links", { org_id: ORG, load_id: args.p_load, token_hash: token, token_plain: token, expires_at, created_by: m?.id ?? null });
      return { id: rec.id, token, expires_at };
    }
    case "revoke_tracking_link": {
      const tl = tableRows("tracking_links").find((x) => x.id === args.p_id);
      if (tl) tl.revoked_at = tl.revoked_at || new Date().toISOString();
      return null;
    }
    case "public_tracking": {
      const tl = tableRows("tracking_links").find((x) => (x.token_plain === args.p_token || x.token_hash === args.p_token) && !x.revoked_at && x.expires_at > new Date().toISOString());
      if (!tl) throw new Error("this tracking link has expired or was turned off");
      const l = tableRows("loads").find((x) => x.id === tl.load_id);
      const o = tableRows("organizations").find((x) => x.id === l?.org_id);
      const live = l && ["accepted", "en_route_pickup", "at_pickup", "in_transit", "at_delivery"].includes(l.status);
      const lastPing = live ? PINGS.filter((p) => p.load_id === l.id).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at))[0] : null;
      const stops = tableRows("load_stops").filter((s) => s.load_id === l?.id && ["pickup", "delivery"].includes(s.type)).sort((a, b) => a.seq - b.seq).map((s) => ({ seq: s.seq, type: s.type, city: s.address?.city ?? null, state: s.address?.state ?? null, appt_start: s.appt_start ?? null, appt_end: s.appt_end ?? null, arrived_at: s.arrived_at ?? null, departed_at: s.departed_at ?? null }));
      const nextStop = stops.find((s) => !s.departed_at);
      return {
        load_number: l?.load_number, customer_ref: l?.customer_ref, status: l?.status,
        carrier: {
          name: o?.name,
          mc_number: o?.mc_number,
          dot_number: o?.dot_number,
          logo_data_url: o?.settings?.branding?.logo_data_url || null,
          brand_color: o?.settings?.branding?.tracking_color || o?.settings?.branding?.primary_color || "#0A2342",
          tracking_tagline: o?.settings?.branding?.tracking_tagline || null,
        },
        expires_at: tl.expires_at,
        stops,
        position: lastPing ? { lat: Math.round(lastPing.lat * 1000) / 1000, lng: Math.round(lastPing.lng * 1000) / 1000, recorded_at: lastPing.recorded_at } : null,
        next_stop: lastPing && nextStop ? { seq: nextStop.seq, city: nextStop.city, state: nextStop.state, eta: new Date(Date.now() + 4 * 3600000).toISOString() } : null,
      };
    }

    case "message_threads":
      return tableRows("drivers")
        .filter((d) => d.org_id === args.p_org && !d.archived_at)
        .map((d) => {
          const ms = tableRows("messages").filter((x) => x.org_id === args.p_org && x.driver_id === d.id).sort((a, b) => b.created_at.localeCompare(a.created_at));
          const lm = ms[0];
          const fromDrv = (x: R) => !x.sender_member_id || (!!d.member_id && x.sender_member_id === d.member_id);
          return { driver_id: d.id, driver_name: `${d.first_name} ${d.last_name ?? ""}`.trim(), last_body: lm?.body ?? null, last_at: lm?.created_at ?? null, last_from_driver: lm ? fromDrv(lm) : false, unread: ms.filter((x) => !x.read_at && fromDrv(x)).length };
        })
        .sort((a, b) => compareVals(b.last_at, a.last_at) || a.driver_name.localeCompare(b.driver_name));
    case "message_thread": return rpcMessageThread(args.p_org, args.p_driver, args.p_limit ?? 100);
    case "mark_thread_read": {
      const drvId = currentMember(args.p_org)?.role === "driver" ? currentDriverId() : args.p_driver;
      const drv = tableRows("drivers").find((d) => d.id === drvId);
      const meDriver = currentMember(args.p_org)?.role === "driver";
      let n = 0;
      for (const msg of tableRows("messages")) {
        if (msg.org_id !== args.p_org || msg.driver_id !== drvId || msg.read_at) continue;
        const isFromDriver = !msg.sender_member_id || (!!drv?.member_id && msg.sender_member_id === drv.member_id);
        if (isFromDriver !== meDriver) { msg.read_at = new Date().toISOString(); n++; }
      }
      return n;
    }
    case "send_message":
      return insertRow("messages", { org_id: args.p_org, driver_id: args.p_driver, load_id: args.p_load || null, sender_member_id: m?.id ?? OWNER_MEMBER, body: args.p_body.trim(), kind: "chat" }).id;
    case "send_alert": {
      const list = args.p_drivers?.length ? args.p_drivers : tableRows("drivers").filter((d) => d.org_id === args.p_org && !d.archived_at).map((d) => d.id);
      for (const did of list) insertRow("messages", { org_id: args.p_org, driver_id: did, load_id: args.p_load || null, sender_member_id: m?.id ?? OWNER_MEMBER, body: args.p_body.trim(), kind: "alert", require_ack: !!args.p_require_ack, acknowledged_at: null });
      return list.length;
    }
    case "acknowledge_alert": {
      const msg = tableRows("messages").find((x) => x.id === args.p_message);
      const now = new Date().toISOString();
      if (msg) {
        msg.acknowledged_at = msg.acknowledged_at || now;
        msg.read_at = msg.read_at || now;
      }
      return msg?.acknowledged_at ?? now;
    }
    case "alert_acks": {
      const lim = Math.min(Math.max(Number(args.p_limit ?? 30), 1), 100);
      return tableRows("messages")
        .filter((x) => x.org_id === args.p_org && x.kind === "alert")
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, lim)
        .map((x) => {
          const d = tableRows("drivers").find((r) => r.id === x.driver_id);
          return {
            id: x.id, driver_id: x.driver_id,
            driver_name: d ? `${d.first_name} ${d.last_name ?? ""}`.trim() : "Driver",
            body: x.body, require_ack: !!x.require_ack, read_at: x.read_at ?? null, acknowledged_at: x.acknowledged_at ?? null, created_at: x.created_at,
          };
        });
    }

    case "driver_board": {
      const did = currentDriverId() || tableRows("drivers")[0]?.id;
      const d = tableRows("drivers").find((x) => x.id === did);
      if (!d) throw new Error("no driver profile is linked to your login; ask dispatch");
      const cutoff = Date.now() - 3 * 86400000;
      const loads = tableRows("load_drivers")
        .filter((ld) => ld.driver_id === d.id && !ld.rejected_at)
        .map((ld) => {
          const l = tableRows("loads").find((x) => x.id === ld.load_id && x.org_id === args.p_org);
          if (!l) return null;
          if (!(["booked", "assigned", "accepted", "en_route_pickup", "at_pickup", "in_transit", "at_delivery"].includes(l.status) || (l.status === "delivered" && new Date(l.updated_at).getTime() > cutoff))) return null;
          const stops: R[] = tableRows("load_stops").filter((s) => s.load_id === l.id).sort((a, b) => a.seq - b.seq).map((s): R => {
            const base = Math.max(new Date(s.arrived_at || 0).getTime(), new Date(s.appt_start || 0).getTime());
            const end = s.departed_at ? new Date(s.departed_at).getTime() : Date.now();
            const detention_min = s.arrived_at ? Math.max(Math.round((end - base) / 60000) - (s.free_time_min ?? 120), 0) : 0;
            return { ...s, detention_min };
          });
          return {
            id: l.id, load_number: l.load_number, status: l.status, driver_notes: l.driver_notes ?? null, required_docs: l.required_docs ?? [],
            accepted_at: ld.accepted_at ?? null, assigned_at: ld.assigned_at ?? null, loaded_miles: l.loaded_miles ?? null, equipment_type: l.equipment_type ?? null,
            first_appt: stops.map((s) => s.appt_start).filter(Boolean).sort()[0] ?? null,
            docs: [...new Set(tableRows("documents").filter((doc) => doc.load_id === l.id && doc.org_id === args.p_org).map((doc) => doc.type))],
            stops,
          };
        })
        .filter((x): x is NonNullable<typeof x> => !!x)
        .sort((a, b) => compareVals(a.first_appt, b.first_appt));
      const due = rpcComplianceDue(args.p_org, 30).filter((c) => c.subject_kind === "driver" && c.subject_id === d.id);
      return { driver_id: d.id, driver_name: `${d.first_name} ${d.last_name ?? ""}`.trim(), preferred_language: d.preferred_language || "en", loads, due };
    }
    case "driver_accept_load": {
      const did = currentDriverId();
      const ld = tableRows("load_drivers").find((x) => x.load_id === args.p_load && (!did || x.driver_id === did));
      if (ld) ld.accepted_at = new Date().toISOString();
      const l = tableRows("loads").find((x) => x.id === args.p_load);
      if (l && ["booked", "assigned"].includes(l.status)) l.status = "accepted";
      return l?.status ?? "accepted";
    }
    case "driver_reject_load": {
      const did = currentDriverId();
      const ld = tableRows("load_drivers").find((x) => x.load_id === args.p_load && (!did || x.driver_id === did));
      if (ld) ld.rejected_at = new Date().toISOString();
      const l = tableRows("loads").find((x) => x.id === args.p_load);
      if (l && !tableRows("load_drivers").some((x) => x.load_id === l.id && !x.rejected_at)) l.status = "booked";
      return l?.status ?? "booked";
    }
    case "driver_send_message":
      return insertRow("messages", { org_id: args.p_org, driver_id: currentDriverId(), load_id: args.p_load || null, sender_member_id: DRIVER_MEMBER, body: args.p_body.trim(), kind: "chat" }).id;
    case "stop_arrive": {
      const s = tableRows("load_stops").find((x) => x.id === args.p_stop);
      if (!s) throw new Error("stop not found");
      s.arrived_at = args.p_at || new Date().toISOString();
      const l = tableRows("loads").find((x) => x.id === s.load_id);
      if (l) { l.status = s.type === "pickup" ? "at_pickup" : "at_delivery"; l.updated_at = s.arrived_at; }
      return s.arrived_at;
    }
    case "stop_depart": {
      const s = tableRows("load_stops").find((x) => x.id === args.p_stop);
      if (!s) throw new Error("stop not found");
      s.departed_at = args.p_at || new Date().toISOString();
      const l = tableRows("loads").find((x) => x.id === s.load_id);
      if (l) {
        const stops = tableRows("load_stops").filter((x) => x.load_id === l.id).sort((a, b) => a.seq - b.seq);
        const last = stops[stops.length - 1];
        if (last?.id === s.id) {
          l.status = "delivered";
          l.earned_on = localDayOfTs(s.departed_at);
          const haveDocs = new Set(tableRows("documents").filter((d) => d.load_id === l.id).map((d) => d.type));
          l.billing_status = (l.required_docs ?? []).every((req: string) => haveDocs.has(req)) ? "ready" : "not_ready";
        } else {
          l.status = "in_transit";
        }
        l.updated_at = s.departed_at;
      }
      return s.departed_at;
    }
    case "driver_ping": {
      const did = currentDriverId() || tableRows("drivers")[0]?.id;
      const l = tableRows("loads").find((x) => x.org_id === args.p_org && ["en_route_pickup", "at_pickup", "in_transit", "at_delivery", "accepted", "assigned", "booked"].includes(x.status) && tableRows("load_drivers").some((ld) => ld.load_id === x.id && ld.driver_id === did && !ld.rejected_at));
      const aa = tableRows("asset_assignments").find((x) => x.org_id === args.p_org && x.driver_id === did && !x.ends_on);
      const trkId = l?.truck_id ?? aa?.truck_id ?? null;
      for (const p of args.p_points ?? []) {
        PINGS.push({ driver_id: did, truck_id: trkId, load_id: l?.id ?? null, ...p });
      }
      return (args.p_points ?? []).length;
    }

    case "driver_scale_binder": {
      const did = currentDriverId() || tableRows("drivers").find((x) => x.org_id === args.p_org && !x.archived_at)?.id;
      const d = tableRows("drivers").find((x) => x.id === did);
      if (!d) throw new Error("no driver profile is linked to your login; ask dispatch");
      const o = tableRows("organizations").find((x) => x.id === args.p_org);
      const l = tableRows("loads").find((x) => x.org_id === args.p_org && ["en_route_pickup", "at_pickup", "in_transit", "at_delivery", "accepted", "assigned", "booked"].includes(x.status) && tableRows("load_drivers").some((ld) => ld.load_id === x.id && ld.driver_id === d.id && !ld.rejected_at));
      const cust = l ? tableRows("customers").find((c) => c.id === l.customer_id) : null;
      const aa = tableRows("asset_assignments").find((x) => x.org_id === args.p_org && x.driver_id === d.id && !x.ends_on);
      const trk = tableRows("assets").find((a) => a.id === (l?.truck_id ?? aa?.truck_id))
        ?? tableRows("assets").find((a) => a.org_id === args.p_org && a.owner_driver_id === d.id && a.kind === "truck" && !a.archived_at)
        ?? tableRows("assets").find((a) => a.org_id === args.p_org && a.kind === "truck" && !a.archived_at);
      const trl = tableRows("assets").find((a) => a.id === (l?.trailer_id ?? aa?.trailer_id));
      const stops = l ? tableRows("load_stops").filter((s) => s.load_id === l.id).sort((a, b) => a.seq - b.seq) : [];
      const loadDocs = l ? [...new Set(tableRows("documents").filter((doc) => doc.load_id === l.id && doc.org_id === args.p_org).map((doc) => doc.type))] : [];
      const pings = PINGS.filter((p) => p.driver_id === d.id).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));
      const lastP = pings[0] ?? null;
      const ns = stops.find((s) => !s.departed_at);
      let next_stop = null;
      if (ns && lastP && ns.lat != null) {
        const distMi = Math.round(Math.hypot((ns.lat - lastP.lat) * 69, (ns.lng - lastP.lng) * 53) * 1.15);
        const spd = Math.max(Number(lastP.speed_mph || 55), 35);
        const minsRem = Math.max(Math.round((distMi / spd) * 60), 5);
        const eta = new Date(new Date(lastP.recorded_at).getTime() + minsRem * 60000).toISOString();
        next_stop = {
          seq: ns.seq, type: ns.type, name: ns.name, city: ns.address?.city, state: ns.address?.state,
          miles: distMi, minutes_remaining: minsRem, eta, appt_start: ns.appt_start, appt_end: ns.appt_end,
          arrived_at: ns.arrived_at ?? null,
        };
      }
      const docs = tableRows("documents")
        .filter((doc) => doc.org_id === args.p_org && (doc.driver_id === d.id || (trk && doc.asset_id === trk.id) || (l && doc.load_id === l.id)))
        .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
        .slice(0, 25);
      const recentFuel = tableRows("fuel_purchases")
        .filter((f) => f.org_id === args.p_org && (f.driver_id === d.id || (trk && f.truck_id === trk.id)))
        .sort((a, b) => String(b.purchased_at ?? "").localeCompare(String(a.purchased_at ?? "")))
        .slice(0, 12);
      const recentMiles = trk
        ? tableRows("load_state_miles")
            .filter((sm) => sm.org_id === args.p_org && sm.truck_id === trk.id)
            .sort((a, b) => String(b.traveled_on ?? b.created_at ?? "").localeCompare(String(a.traveled_on ?? a.created_at ?? "")))
            .slice(0, 12)
        : [];
      const recentOdo = trk
        ? tableRows("odometer_readings")
            .filter((od) => od.asset_id === trk.id)
            .sort((a, b) => String(b.read_on ?? "").localeCompare(String(a.read_on ?? "")))
            .slice(0, 10)
        : [];
      return {
        carrier: {
          name: o?.name ?? "Miller Freight LLC",
          legal_name: o?.legal_name ?? o?.name ?? "Miller Freight LLC",
          dot_number: o?.dot_number ?? "3812207",
          mc_number: o?.mc_number ?? "MC-1184520",
          phone: o?.phone ?? "(317) 555-0142",
          email: o?.email ?? "dispatch@millerfreight.example",
          address: o?.address ?? { line1: "4100 W Raymond St", city: "Indianapolis", state: "IN", zip: "46241" },
        },
        driver: {
          id: d.id,
          first_name: d.first_name,
          last_name: d.last_name,
          full_name: `${d.first_name} ${d.last_name ?? ""}`.trim(),
          phone: d.phone ?? null,
          email: d.email ?? null,
          employment_type: d.employment_type ?? "company_driver",
          cdl_number: d.cdl_number ?? null,
          cdl_state: d.cdl_state ?? "IN",
          cdl_class: d.cdl_class ?? "A",
          cdl_endorsements: d.cdl_endorsements ?? [],
          cdl_expires_on: d.cdl_expires_on ?? null,
          medical_expires_on: d.medical_expires_on ?? null,
          twic_expires_on: d.twic_expires_on ?? null,
          hazmat_expires_on: d.hazmat_expires_on ?? null,
          mvr_reviewed_on: d.mvr_reviewed_on ?? null,
          drug_test_on: d.drug_test_on ?? null,
        },
        truck: trk ? {
          id: trk.id,
          unit_number: trk.unit_number,
          year: trk.year,
          make: trk.make,
          model: trk.model,
          vin: trk.vin,
          plate: trk.plate,
          plate_state: trk.plate_state,
          odometer_miles: trk.odometer_miles,
          registration_expires_on: trk.registration_expires_on,
          insurance_policy: trk.insurance_policy,
          insurance_expires_on: trk.insurance_expires_on,
          annual_inspection_on: trk.annual_inspection_on,
          eld_provider: trk.eld_provider,
          status: trk.status,
        } : null,
        trailer: trl ? {
          id: trl.id,
          unit_number: trl.unit_number,
          equipment_type: trl.equipment_type,
          year: trl.year,
          make: trl.make,
          model: trl.model,
          vin: trl.vin,
          plate: trl.plate,
          plate_state: trl.plate_state,
          registration_expires_on: trl.registration_expires_on,
          annual_inspection_on: trl.annual_inspection_on,
        } : null,
        active_load: l ? {
          id: l.id,
          load_number: l.load_number,
          status: l.status,
          customer_name: cust?.name ?? "Customer",
          customer_ref: l.customer_ref,
          commodity: l.commodity,
          weight_lbs: l.weight_lbs,
          pallets: l.pallets,
          seal_number: l.seal_number,
          loaded_miles: l.loaded_miles,
          stops,
          docs: loadDocs,
        } : null,
        last_ping: lastP ? {
          lat: lastP.lat,
          lng: lastP.lng,
          speed_mph: lastP.speed_mph,
          heading: lastP.heading,
          recorded_at: lastP.recorded_at,
          next_stop,
        } : null,
        documents: docs,
        recent_fuel: recentFuel,
        recent_miles: recentMiles,
        recent_odometer: recentOdo,
      };
    }

    case "driver_update_scale_binder": {
      const p = args.p_data ?? {};
      const did = currentDriverId() || p.driver_id || tableRows("drivers").find((x) => x.org_id === args.p_org && !x.archived_at)?.id;
      const d = tableRows("drivers").find((x) => x.id === did);
      if (!d) throw new Error("no driver profile is linked to your login; ask dispatch");
      const l = tableRows("loads").find((x) => x.id === p.load_id)
        ?? tableRows("loads").find((x) => x.org_id === args.p_org && ["en_route_pickup", "at_pickup", "in_transit", "at_delivery", "accepted", "assigned", "booked"].includes(x.status) && tableRows("load_drivers").some((ld) => ld.load_id === x.id && ld.driver_id === d.id && !ld.rejected_at));
      const aa = tableRows("asset_assignments").find((x) => x.org_id === args.p_org && x.driver_id === d.id && !x.ends_on);
      const trk = tableRows("assets").find((a) => a.id === (p.truck_id ?? l?.truck_id ?? aa?.truck_id))
        ?? tableRows("assets").find((a) => a.org_id === args.p_org && a.owner_driver_id === d.id && a.kind === "truck" && !a.archived_at)
        ?? tableRows("assets").find((a) => a.org_id === args.p_org && a.kind === "truck" && !a.archived_at);

      if (p.cdl_number) d.cdl_number = String(p.cdl_number).trim();
      if (p.cdl_state) d.cdl_state = String(p.cdl_state).trim().toUpperCase().slice(0, 2);
      if (p.cdl_class) d.cdl_class = String(p.cdl_class).trim().toUpperCase();
      if (p.cdl_expires_on) d.cdl_expires_on = String(p.cdl_expires_on);
      if (p.medical_expires_on) d.medical_expires_on = String(p.medical_expires_on);

      if (trk) {
        if (p.plate) trk.plate = String(p.plate).trim().toUpperCase();
        if (p.plate_state) trk.plate_state = String(p.plate_state).trim().toUpperCase().slice(0, 2);
        if (p.vin) trk.vin = String(p.vin).trim().toUpperCase();
        if (p.registration_expires_on) trk.registration_expires_on = String(p.registration_expires_on);
        if (p.insurance_policy) trk.insurance_policy = String(p.insurance_policy).trim();
        if (p.insurance_expires_on) trk.insurance_expires_on = String(p.insurance_expires_on);
        if (p.annual_inspection_on) trk.annual_inspection_on = String(p.annual_inspection_on);
        const odo = Number(String(p.odometer_miles ?? "").replace(/\D/g, "")) || 0;
        if (odo > 0) {
          trk.odometer_miles = Math.max(Number(trk.odometer_miles ?? 0), odo);
          insertRow("odometer_readings", { org_id: args.p_org, asset_id: trk.id, driver_id: d.id, read_on: today(), miles: odo, source: "driver", note: "Updated from Driver Scale Binder" });
        }
      }

      if (l && p.seal_number) {
        l.seal_number = String(p.seal_number).trim();
        l.updated_at = new Date().toISOString();
      }

      if (p.doc_type) {
        const dt = String(p.doc_type).trim();
        const doc = insertRow("documents", {
          org_id: args.p_org,
          type: dt,
          storage_path: p.storage_path || `${args.p_org}/binder/${uid()}.pdf`,
          file_name: p.file_name || `${dt.toUpperCase()}_${today()}.pdf`,
          mime_type: p.mime_type || "application/pdf",
          size_bytes: Number(p.size_bytes ?? 145000),
          load_id: ["bol", "pod", "rate_con", "scale_ticket", "lumper_receipt"].includes(dt) ? (l?.id ?? null) : null,
          driver_id: d.id,
          asset_id: ["registration", "insurance"].includes(dt) ? (trk?.id ?? null) : null,
          visible_to_driver: true,
          source: "driver_app",
          uploaded_by: DRIVER_MEMBER,
        });
        if (p.compliance_name && p.expires_on) {
          insertRow("compliance_items", {
            org_id: args.p_org,
            driver_id: ["cdl", "medical_card"].includes(dt) ? d.id : null,
            asset_id: ["registration", "insurance"].includes(dt) ? (trk?.id ?? null) : null,
            name: String(p.compliance_name).trim(),
            expires_on: String(p.expires_on),
            document_id: doc.id,
            notes: p.notes || "Submitted by driver from cab app",
          });
        }
      }
      return runRpc("driver_scale_binder", { p_org: args.p_org });
    }

    case "driver_log_fuel_and_miles": {
      const p = args.p_data ?? {};
      const kind = p.kind || "fuel";
      const did = currentDriverId() || tableRows("drivers").find((x) => x.org_id === args.p_org && !x.archived_at)?.id;
      const d = tableRows("drivers").find((x) => x.id === did);
      if (!d) throw new Error("no driver profile is linked to your login; ask dispatch");
      const l = tableRows("loads").find((x) => x.id === p.load_id)
        ?? tableRows("loads").find((x) => x.org_id === args.p_org && ["en_route_pickup", "at_pickup", "in_transit", "at_delivery", "accepted", "assigned", "booked"].includes(x.status) && tableRows("load_drivers").some((ld) => ld.load_id === x.id && ld.driver_id === d.id && !ld.rejected_at));
      const aa = tableRows("asset_assignments").find((x) => x.org_id === args.p_org && x.driver_id === d.id && !x.ends_on);
      const trk = tableRows("assets").find((a) => a.id === (p.truck_id ?? l?.truck_id ?? aa?.truck_id))
        ?? tableRows("assets").find((a) => a.org_id === args.p_org && a.owner_driver_id === d.id && a.kind === "truck" && !a.archived_at)
        ?? tableRows("assets").find((a) => a.org_id === args.p_org && a.kind === "truck" && !a.archived_at);
      if (!trk) throw new Error("no truck assigned");

      const st = String(p.state || "IN").trim().toUpperCase().slice(0, 2);
      const odo = Number(String(p.odometer ?? p.odometer_miles ?? "").replace(/\D/g, "")) || null;
      let fuel_id: string | null = null;
      let expense_id: string | null = null;
      let odometer_id: string | null = null;
      let state_miles_id: string | null = null;

      if (kind === "fuel") {
        const gal = Number(p.gallons ?? 0);
        const def = Number(p.def_gallons ?? 0);
        const tot = Number(p.total_cents ?? 0);
        const disc = Number(p.discount_cents ?? 0);
        const driverPaid = !!p.driver_paid;
        if (gal <= 0 || tot <= 0) throw new Error("enter gallons and total cost");
        if (driverPaid) {
          expense_id = insertRow("expenses", {
            org_id: args.p_org,
            category: "fuel",
            description: `Driver fuel fill-up (${gal} gal in ${st})`,
            vendor: p.vendor || "Fuel Stop",
            amount_cents: Math.max(tot - disc, 0),
            spent_on: today(),
            payment_method: "card",
            load_id: l?.id ?? null,
            asset_id: trk.id,
            driver_id: d.id,
            driver_paid: true,
            charge_to_driver: false,
            created_by: DRIVER_MEMBER,
          }).id;
        }
        fuel_id = insertRow("fuel_purchases", {
          org_id: args.p_org,
          truck_id: trk.id,
          driver_id: d.id,
          load_id: l?.id ?? null,
          purchased_at: p.purchased_at || new Date().toISOString(),
          state: st,
          city: p.city || null,
          vendor: p.vendor || "Travel Plaza",
          gallons: gal,
          def_gallons: def,
          reefer_gallons: 0,
          total_cents: tot,
          discount_cents: disc,
          odometer: odo,
          source: "driver_app",
          card_provider: p.card_provider || (driverPaid ? "driver_reimburse" : "efs"),
          expense_id,
        }).id;
      }

      if (odo && odo > 0) {
        trk.odometer_miles = Math.max(Number(trk.odometer_miles ?? 0), odo);
        odometer_id = insertRow("odometer_readings", {
          org_id: args.p_org,
          asset_id: trk.id,
          driver_id: d.id,
          read_on: today(),
          miles: odo,
          source: "driver",
          note: p.note || (kind === "fuel" ? "Fuel fill-up odometer" : "Driver odometer check-in"),
        }).id;
      }

      const mi = Number(p.state_miles ?? p.miles ?? 0);
      if (mi > 0 && /^[A-Z]{2}$/.test(st)) {
        state_miles_id = insertRow("load_state_miles", {
          org_id: args.p_org,
          load_id: l?.id ?? null,
          truck_id: trk.id,
          state: st,
          miles: mi,
          loaded: p.loaded !== false,
          source: "manual",
          traveled_on: p.traveled_on || today(),
        }).id;
      }

      return { ok: true, fuel_id, expense_id, odometer_id, state_miles_id };
    }

    case "org_numbering": {
      const o = tableRows("organizations").find((x) => x.id === args.p_org);
      const counters = tableRows("org_counters");
      return [["load", "L-"], ["invoice", "MF-"], ["settlement", "S-"], ["work_order", "WO-"]].map(([name, defP]) => {
        const c = counters.find((x) => x.org_id === args.p_org && x.name === name);
        return { name, prefix: o?.settings?.numbering?.[name]?.prefix || defP, next_value: (c?.value ?? 1000) + 1 };
      });
    }
    case "save_org_settings": {
      const o = tableRows("organizations").find((x) => x.id === args.p_org);
      if (!o) return null;
      const p = args.p ?? {};
      if (p.profile) Object.assign(o, p.profile);
      const cur = o.settings ?? {};
      o.settings = {
        ...cur,
        ...(p.numbering ? { numbering: { ...(cur.numbering ?? {}), ...p.numbering } } : {}),
        ...(p.branding ? { branding: { ...(cur.branding ?? {}), ...p.branding } } : {}),
        ...(p.factoring ? { factoring: { ...(cur.factoring ?? {}), ...p.factoring } } : {}),
        ...(p.integrations ? { integrations: { ...(cur.integrations ?? {}), ...p.integrations } } : {}),
        ...(p.voice ? { voice: { enabled: !!p.voice.enabled } } : {}),
        ...(p.arrival ? { arrival: { mode: p.arrival.mode } } : {}),
      };
      if (p.arrival && !["tap", "ask", "auto"].includes(p.arrival.mode)) throw new Error("arrival.mode must be tap, ask or auto");
      return null;
    }
    case "member_permissions": {
      const me = currentMember(args.p_org);
      if (!me) throw new Error("not allowed");
      return {
        member_id: me.id,
        role: me.role,
        permissions: demoMemberPerms(me),
        overrides: me.role === "owner" ? {} : (me.permission_overrides ?? {}),
      };
    }
    case "save_member_permissions": {
      const target = tableRows("members").find((x) => x.id === args.p_member && !x.archived_at);
      if (!target) throw new Error("member not found");
      if (target.role === "owner") throw new Error("owner always has all permissions");
      const clean: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(args.p_overrides ?? {})) {
        if (typeof v === "boolean") clean[k] = v;
      }
      target.permission_overrides = clean;
      return {
        member_id: target.id,
        role: target.role,
        overrides: clean,
        permissions: demoMemberPerms(target),
      };
    }
    case "team_roster": {
      const order: Record<string, number> = { owner: 0, admin: 1, dispatcher: 2, accountant: 3, maintenance: 4, driver: 5 };
      return tableRows("members")
        .filter((x) => x.org_id === args.p_org && !x.archived_at && x.role !== "driver")
        .sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || String(a.first_name ?? "").localeCompare(String(b.first_name ?? "")))
        .map((x) => {
          const pp = x.pay_profile_id ? tableRows("pay_profiles").find((p) => p.id === x.pay_profile_id) : null;
          return {
            id: x.id, user_id: x.user_id, role: x.role, first_name: x.first_name, last_name: x.last_name,
            phone: x.phone, joined_at: x.joined_at, pay_profile_id: x.pay_profile_id, pay_profile_name: pp?.name ?? null,
            overrides: x.permission_overrides ?? {}, permissions: demoMemberPerms(x),
          };
        });
    }
    case "dispatcher_my_commission": {
      const me = currentMember(args.p_org);
      if (!me || me.role === "driver") throw new Error("not allowed");
      const moneyOk = demoHasPerm(args.p_org, "view_money");
      const rules = tableRows("pay_rules").filter((r) => r.pay_profile_id === me.pay_profile_id);
      const pctRule = rules.find((r) => r.kind === "commission_pct" || r.kind === "revenue_pct");
      const flatRule = rules.find((r) => r.kind === "flat_per_load");
      const pct = Number(pctRule?.pct ?? 0);
      const flat = Number(flatRule?.rate_cents ?? 0);
      const stmts = tableRows("settlements").filter((s) => s.org_id === args.p_org && s.member_id === me.id && s.status !== "void").map((s) => ({
        ...s,
        lines: tableRows("settlement_lines").filter((sl) => sl.settlement_id === s.id).map((sl) => {
          const l = sl.load_id ? tableRows("loads").find((x) => x.id === sl.load_id) : null;
          return { id: sl.id, description: sl.description, amount_cents: sl.amount_cents, direction: sl.direction, load_number: l?.load_number ?? null, note: moneyOk ? sl.calc_trace?.text ?? null : null };
        }),
      }));
      const pending = tableRows("loads").filter((l) => l.org_id === args.p_org && l.dispatcher_id === me.id && !["draft", "cancelled"].includes(l.status) && !tableRows("settlement_lines").some((sl) => sl.load_id === l.id && tableRows("settlements").some((s) => s.id === sl.settlement_id && s.member_id === me.id && s.status !== "void")))
        .slice(0, 30)
        .map((l) => ({
          load_id: l.id, load_number: l.load_number, status: l.status, earned_on: l.earned_on,
          estimated_commission_cents: flat > 0 ? flat : pct > 0 ? Math.round(Number(l.linehaul_cents ?? 0) * pct) : 0,
        }));
      return {
        member_id: me.id, role: me.role, has_pay_profile: !!me.pay_profile_id,
        rules: rules.map((r) => ({ kind: r.kind, pct: r.pct ?? null, rate_cents: r.rate_cents ?? null, basis: r.pct_basis ?? null })),
        statements: stmts,
        pending_loads: pending,
      };
    }
    case "set_driver_dispatch_block": {
      const d = tableRows("drivers").find((x) => x.id === args.p_driver && !x.archived_at);
      if (!d) throw new Error("driver not found");
      d.dispatch_blocked = !!args.p_blocked;
      d.block_reason = d.dispatch_blocked ? (String(args.p_reason ?? "").trim() || "Blocked from dispatch") : null;
      d.blocked_at = d.dispatch_blocked ? new Date().toISOString() : null;
      return { driver_id: d.id, dispatch_blocked: d.dispatch_blocked, block_reason: d.block_reason };
    }
    case "import_customers_from_loads": {
      let created = 0, linked = 0;
      for (const de of tableRows("document_extractions")) {
        if (de.org_id !== args.p_org || !de.created_load_id || !de.result?.customer?.name) continue;
        const cname = String(de.result.customer.name).trim();
        let cust = tableRows("customers").find((c) => c.org_id === args.p_org && !c.archived_at && c.name?.toLowerCase() === cname.toLowerCase());
        if (!cust) {
          cust = insertRow("customers", { org_id: args.p_org, name: cname, mc_number: de.result.customer.mc_number || null, billing_email: de.result.customer.billing_email || null, is_broker: true });
          created++;
        }
        const l = tableRows("loads").find((x) => x.id === de.created_load_id && !x.customer_id);
        if (l) { l.customer_id = cust.id; linked++; }
      }
      return { created, linked };
    }
    case "customer_stats": {
      const moneyOk = demoHasPerm(args.p_org, "view_money");
      const m = new Map<string, { customer_id: string; load_count: number; revenue_cents: number }>();
      for (const l of tableRows("loads")) {
        if (l.org_id !== args.p_org || !l.customer_id || ["draft", "cancelled"].includes(l.status)) continue;
        const cur = m.get(l.customer_id) ?? { customer_id: l.customer_id, load_count: 0, revenue_cents: 0 };
        cur.load_count += 1;
        cur.revenue_cents += loadRevenueCents(l);
        m.set(l.customer_id, cur);
      }
      return [...m.values()].map((r) => ({ ...r, revenue_cents: moneyOk ? r.revenue_cents : null }));
    }
    case "set_member_role": {
      const mb = tableRows("members").find((x) => x.id === args.p_member);
      if (mb) mb.role = args.p_role;
      return null;
    }
    case "archive_member": {
      const mb = tableRows("members").find((x) => x.id === args.p_member);
      if (mb) mb.archived_at = new Date().toISOString();
      for (const d of tableRows("drivers")) if (d.member_id === args.p_member) d.member_id = null;
      return null;
    }
    case "create_invite": {
      const token = "inv_" + uid().replace(/-/g, "");
      insertRow("invites", { org_id: args.p_org, email: args.p_email, role: args.p_role, driver_id: args.p_driver || null, token_hash: token, invited_by: m?.user_id ?? USER_ID, expires_at: new Date(Date.now() + 7 * 86400000).toISOString() });
      return token;
    }
    case "revoke_invite": {
      const i = tableRows("invites").find((x) => x.id === args.p_id);
      if (i) i.revoked_at = new Date().toISOString();
      return null;
    }
    case "invite_preview": {
      const i = tableRows("invites").find((x) => x.token_hash === args.p_token && !x.accepted_at && !x.revoked_at);
      if (!i) throw new Error("this invite link is not valid");
      const o = tableRows("organizations").find((x) => x.id === i.org_id);
      return [{ org_name: o?.name || "Miller Freight LLC", role: i.role, email: i.email }];
    }
    case "accept_invite": {
      const i = tableRows("invites").find((x) => x.token_hash === args.p_token);
      if (i) i.accepted_at = new Date().toISOString();
      return i?.org_id ?? ORG;
    }
    case "create_organization": {
      const o = insertRow("organizations", { name: args.p_name || "New Carrier LLC", timezone: args.p_timezone || "America/Chicago" });
      insertRow("members", { org_id: o.id, user_id: USER_ID, role: "owner", first_name: "Adam", last_name: "Miller", joined_at: new Date().toISOString() });
      return o.id;
    }

    case "add_company": {
      const name = String(args.p_name || "").trim();
      if (!name) throw new Error("company name required");
      const ein = String(args.p_ein || "").replace(/[^0-9]/g, "");
      if (args.p_ein && ein.length !== 9) throw new Error("EIN must be 9 digits like 12-3456789");
      const o = insertRow("organizations", { name, legal_name: args.p_legal_name || null, mc_number: args.p_mc || null,
        dot_number: args.p_dot || null, ein: ein ? ein.slice(0, 2) + "-" + ein.slice(2) : null, timezone: "America/Chicago" });
      insertRow("members", { org_id: o.id, user_id: USER_ID, role: "owner", first_name: "Adam", last_name: "Miller", joined_at: new Date().toISOString() });
      for (const t of tableRows("charge_types").filter((t) => t.org_id === ORG)) {
        const { id: _id, ...rest } = t; void _id;
        insertRow("charge_types", { ...rest, org_id: o.id });
      }
      return o.id;
    }

    // ---- Parity & Integrations RPCs ----
    case "accept_fuel_extraction": {
      const ex = tableRows("document_extractions").find((x) => x.id === args.p_extraction);
      if (!ex) throw new Error("extraction not found");
      const r = args.p_result ?? {};
      const rows = Array.isArray(r.rows) ? r.rows : [r];
      const tSole = tableRows("assets").filter((a) => a.org_id === ex.org_id && a.kind === "truck" && !a.archived_at);
      let cnt = 0;
      for (const row of rows) {
        const trk = row.truck_id || r.truck_id || (tSole.length === 1 ? tSole[0].id : null);
        if (!trk) throw new Error("select a truck for every fuel row");
        insertRow("fuel_purchases", {
          org_id: ex.org_id, truck_id: trk, driver_id: row.driver_id || r.driver_id || null,
          purchased_at: row.purchased_at || new Date().toISOString(), state: String(row.state || "IN").slice(0, 2).toUpperCase(),
          city: row.city || null, vendor: row.vendor || null, gallons: Math.max(Number(row.gallons ?? 0), 0.001),
          reefer_gallons: Number(row.reefer_gallons ?? 0), def_gallons: Number(row.def_gallons ?? 0),
          total_cents: Number(row.total_cents ?? 0), discount_cents: Number(row.discount_cents ?? 0),
          odometer: row.odometer ?? null, source: "scan", card_provider: row.card_provider || null, receipt_document_id: ex.document_id,
        });
        if (row.odometer) {
          const a = tableRows("assets").find((x) => x.id === trk);
          if (a) a.odometer_miles = Math.max(Number(a.odometer_miles ?? 0), Number(row.odometer));
        }
        cnt++;
      }
      ex.status = "accepted"; ex.reviewed_at = new Date().toISOString(); ex.corrections = { original: ex.result, final: r };
      return cnt;
    }
    case "accept_expense_extraction": {
      const ex = tableRows("document_extractions").find((x) => x.id === args.p_extraction);
      if (!ex) throw new Error("extraction not found");
      const r = args.p_result ?? {};
      const sole = tableRows("assets").filter((a) => a.org_id === ex.org_id && a.kind === "truck" && !a.archived_at);
      const assetId = r.asset_id || (sole.length === 1 ? sole[0].id : null);
      if (ex.kind === "shop_invoice") {
        if (!assetId) throw new Error("pick a truck or trailer");
        const labor = Number(r.labor_cents ?? 0), parts = Number(r.parts_cents ?? 0), other = Number(r.other_cents ?? Math.max(0, Number(r.total_cents ?? 0) - labor - parts));
        const wo = insertRow("work_orders", {
          org_id: ex.org_id, number: nextNumber(ex.org_id, "work_order", "WO-"), asset_id: assetId,
          status: r.close_now !== false ? "closed" : "open", opened_on: r.date || today(), closed_on: r.close_now !== false ? (r.date || today()) : null,
          odometer_miles: r.odometer_miles ?? null, vendor: r.vendor || null, description: r.description || "Shop repair",
          labor_cents: labor, parts_cents: parts, other_cents: other, document_id: ex.document_id, created_by: m?.id ?? null,
        });
        if (labor + parts + other > 0 && r.record_expense !== false) {
          insertRow("expenses", { org_id: ex.org_id, category: "repairs", description: r.description || "Shop repair", vendor: r.vendor || null, amount_cents: labor + parts + other, spent_on: r.date || today(), asset_id: assetId, receipt_document_id: ex.document_id });
        }
        ex.status = "accepted"; ex.reviewed_at = new Date().toISOString();
        return wo.id;
      }
      const exp = insertRow("expenses", {
        org_id: ex.org_id, category: r.category || "other", description: r.description || null, vendor: r.vendor || null,
        amount_cents: Number(r.amount_cents ?? r.total_cents ?? 0), spent_on: r.spent_on || r.date || today(),
        payment_method: r.payment_method || "card", asset_id: assetId, driver_id: r.driver_id || null,
        driver_paid: !!r.driver_paid, charge_to_driver: !!r.charge_to_driver, receipt_document_id: ex.document_id,
      });
      ex.status = "accepted"; ex.reviewed_at = new Date().toISOString();
      return exp.id;
    }
    case "accept_compliance_extraction": {
      const ex = tableRows("document_extractions").find((x) => x.id === args.p_extraction);
      if (!ex) throw new Error("extraction not found");
      const r = args.p_result ?? {};
      const kind = String(r.doc_kind || "custom").toLowerCase();
      if (r.driver_id) {
        const d = tableRows("drivers").find((x) => x.id === r.driver_id);
        if (d && r.expires_on) {
          if (kind === "cdl") { d.cdl_expires_on = r.expires_on; if (r.identifier) d.cdl_number = r.identifier; if (r.state) d.cdl_state = r.state; }
          else if (kind === "medical_card") d.medical_expires_on = r.expires_on;
          else if (kind === "twic") d.twic_expires_on = r.expires_on;
          else if (kind === "hazmat") d.hazmat_expires_on = r.expires_on;
          else insertRow("compliance_items", { org_id: ex.org_id, driver_id: r.driver_id, name: r.name || kind, expires_on: r.expires_on, document_id: ex.document_id });
        }
      } else if (r.asset_id) {
        const a = tableRows("assets").find((x) => x.id === r.asset_id);
        if (a && r.expires_on) {
          if (kind === "registration") a.registration_expires_on = r.expires_on;
          else if (kind === "insurance") a.insurance_expires_on = r.expires_on;
          else if (kind === "annual_inspection") a.annual_inspection_on = r.expires_on;
          else insertRow("compliance_items", { org_id: ex.org_id, asset_id: r.asset_id, name: r.name || kind, expires_on: r.expires_on, document_id: ex.document_id });
        }
      } else if (r.expires_on) {
        insertRow("compliance_items", { org_id: ex.org_id, name: r.name || kind, expires_on: r.expires_on, document_id: ex.document_id });
      }
      ex.status = "accepted"; ex.reviewed_at = new Date().toISOString();
      return ex.document_id;
    }
    case "accept_remittance_extraction": {
      const ex = tableRows("document_extractions").find((x) => x.id === args.p_extraction);
      if (!ex) throw new Error("extraction not found");
      const r = args.p_result ?? {};
      const cid = r.customer_id || ex.matched_customer_id || tableRows("customers").find((c) => c.org_id === ex.org_id && c.is_factoring_company)?.id;
      if (!cid) throw new Error("pick a customer / factoring company");
      const pid = runRpc("record_payment", { p_org: ex.org_id, p_customer: cid, p_received_on: r.received_on || today(), p_method: "factoring", p_reference: r.reference || null, p_gross: Number(r.gross_cents ?? 0), p_fee: Number(r.fee_cents ?? 0), p_reserve: Number(r.reserve_cents ?? 0), p_apps: r.applications ?? [], p_notes: r.notes || null });
      ex.status = "accepted"; ex.reviewed_at = new Date().toISOString();
      return pid;
    }
    case "create_portal_link": {
      const tok = "demo-portal-" + uid().slice(-12);
      const exp = new Date(Date.now() + (args.p_days ?? 30) * 86400000).toISOString();
      const pl = insertRow("portal_links", { org_id: args.p_org, customer_id: args.p_customer, token_hash: tok, token_plain: tok, expires_at: exp, created_by: m?.id ?? null });
      return { id: pl.id, token: tok, expires_at: exp };
    }
    case "revoke_portal_link": {
      const pl = tableRows("portal_links").find((x) => x.id === args.p_id);
      if (pl) pl.revoked_at = new Date().toISOString();
      return null;
    }
    case "public_portal": {
      const pl = tableRows("portal_links").find((x) => (x.token_plain === args.p_token || x.token_hash === args.p_token) && !x.revoked_at && x.expires_at > new Date().toISOString());
      if (!pl) throw new Error("this portal link is not valid");
      const o = tableRows("organizations").find((x) => x.id === pl.org_id);
      const c = tableRows("customers").find((x) => x.id === pl.customer_id);
      const invs = tableRows("invoices").filter((i) => i.org_id === pl.org_id && i.customer_id === pl.customer_id && i.status !== "void").map((i) => ({
        ...i, balance_cents: Math.max(Number(i.total_cents ?? 0) - Number(i.paid_cents ?? 0), 0),
        factored: !!i.factored_with_id,
        lines: tableRows("invoice_lines").filter((il) => il.invoice_id === i.id),
      }));
      const loads = tableRows("loads").filter((l) => l.org_id === pl.org_id && l.customer_id === pl.customer_id && l.status !== "cancelled").slice(0, 12).map((l) => ({
        id: l.id, load_number: l.load_number, customer_ref: l.customer_ref, status: l.status, billing_status: l.billing_status, earned_on: l.earned_on,
        docs_on_file: [...new Set(tableRows("documents").filter((d) => d.load_id === l.id).map((d) => d.type))],
        stops: tableRows("load_stops").filter((s) => s.load_id === l.id).sort((a, b) => a.seq - b.seq).map((s) => ({ seq: s.seq, type: s.type, city: s.address?.city, state: s.address?.state, appt_start: s.appt_start, arrived_at: s.arrived_at, departed_at: s.departed_at })),
      }));
      return { expires_at: pl.expires_at, carrier: { name: o?.name, legal_name: o?.legal_name, mc_number: o?.mc_number, dot_number: o?.dot_number, email: o?.email, phone: o?.phone, settings: { branding: o?.settings?.branding ?? {} } }, customer: { id: c?.id, name: c?.name, reminders_opted_out: !!c?.reminders_opt_out_at }, invoices: invs, loads };
    }
    case "public_opt_out_reminders": {
      const pl = tableRows("portal_links").find((x) => (x.token_plain === args.p_token || x.token_hash === args.p_token) && !x.revoked_at);
      if (!pl) throw new Error("invalid portal link");
      const c = tableRows("customers").find((x) => x.id === pl.customer_id);
      if (c) c.reminders_opt_out_at = c.reminders_opt_out_at || new Date().toISOString();
      return { opted_out: true, customer_name: c?.name };
    }
    case "invoice_reminder_candidates": {
      const t = today();
      return tableRows("invoices").filter((i) => i.org_id === args.p_org && ["sent", "partially_paid", "overdue"].includes(i.status) && !i.reminders_paused && i.due_on && i.due_on < t).map((i) => {
        const c = tableRows("customers").find((x) => x.id === i.customer_id);
        if (!c || c.reminders_opt_out_at) return null;
        return { invoice_id: i.id, number: i.number, customer_id: c.id, customer_name: c.name, due_on: i.due_on, days_overdue: dayDiff(i.due_on, t), balance_cents: Math.max(Number(i.total_cents ?? 0) - Number(i.paid_cents ?? 0), 0), reminder_count: i.reminder_count ?? 0, last_reminder_at: i.last_reminder_at ?? null, emails: [c.billing_email, ...(c.ap_emails ?? [])].filter(Boolean) };
      }).filter(Boolean);
    }
    case "mark_invoice_reminded": {
      const i = tableRows("invoices").find((x) => x.id === args.p_invoice);
      if (i) { i.last_reminder_at = new Date().toISOString(); i.reminder_count = Number(i.reminder_count ?? 0) + 1; }
      return null;
    }
    case "set_load_stop_coords": {
      for (const c of args.p_coords ?? []) {
        const s = tableRows("load_stops").find((x) => x.id === c.stop_id);
        if (s) { s.lat = c.lat; s.lng = c.lng; }
      }
      return null;
    }
    case "compute_deadhead": {
      const curL = tableRows("loads").find((x) => x.id === args.p_load);
      if (!curL) throw new Error("load not found");
      const curStops = tableRows("load_stops").filter((s) => s.load_id === curL.id).sort((a, b) => a.seq - b.seq);
      const pu = curStops[0];
      let prev = args.p_prev_load ? tableRows("loads").find((x) => x.id === args.p_prev_load) : null;
      if (!prev && curL.truck_id) {
        prev = tableRows("loads").filter((l) => l.id !== curL.id && l.truck_id === curL.truck_id && ["delivered", "completed"].includes(l.status)).sort((a, b) => String(b.earned_on || "").localeCompare(String(a.earned_on || "")))[0] || null;
      }
      const prevStops = prev ? tableRows("load_stops").filter((s) => s.load_id === prev.id).sort((a, b) => a.seq - b.seq) : [];
      const prevDel = prevStops[prevStops.length - 1];
      let miles = 0;
      if (prevDel?.lat != null && pu?.lat != null) {
        miles = Math.round(Math.hypot((pu.lat - prevDel.lat) * 69, (pu.lng - prevDel.lng) * 53) * 1.15);
      }
      curL.empty_miles = miles; curL.previous_load_id = prev?.id ?? null; curL.miles_source = "calculated";
      if (args.p_write_state_miles !== false && miles > 0 && curL.truck_id && pu?.address?.state) {
        insertRow("load_state_miles", { org_id: args.p_org, load_id: curL.id, truck_id: curL.truck_id, state: String(pu.address.state).toUpperCase(), miles, loaded: false, source: "calculated", traveled_on: today() });
      }
      return { empty_miles: miles, previous_load_id: prev?.id ?? null, from_city: prevDel?.address?.city ?? null, from_state: prevDel?.address?.state ?? null, to_city: pu?.address?.city ?? null, to_state: pu?.address?.state ?? null };
    }
    case "create_round_trip": {
      const orig = tableRows("loads").find((x) => x.id === args.p_load);
      if (!orig) throw new Error("load not found");
      const stops = tableRows("load_stops").filter((s) => s.load_id === orig.id).sort((a, b) => a.seq - b.seq);
      const first = stops[0], last = stops[stops.length - 1];
      const newLoad = insertRow("loads", {
        org_id: args.p_org, load_number: nextNumber(args.p_org, "load", "L-"), customer_id: orig.customer_id,
        status: "booked", equipment_type: orig.equipment_type, income_source: orig.income_source, rate_basis: "flat",
        linehaul_cents: args.p_rate_cents ?? orig.linehaul_cents, fuel_surcharge_cents: orig.fuel_surcharge_cents,
        commodity: orig.commodity, loaded_miles: orig.loaded_miles, round_trip_of_id: orig.id, notes: `Return trip of ${orig.load_number}`,
      });
      insertRow("load_stops", { org_id: args.p_org, load_id: newLoad.id, seq: 1, type: "pickup", name: last?.name, address: last?.address, lat: last?.lat, lng: last?.lng, appt_start: new Date(Date.now() + 86400000).toISOString() });
      insertRow("load_stops", { org_id: args.p_org, load_id: newLoad.id, seq: 2, type: "delivery", name: first?.name, address: first?.address, lat: first?.lat, lng: first?.lng, appt_start: new Date(Date.now() + 2 * 86400000).toISOString() });
      return newLoad.id;
    }
    case "instantiate_load_template": {
      const tpl = tableRows("load_templates").find((x) => x.id === args.p_template);
      if (!tpl) throw new Error("template not found");
      const base = args.p_start_date || tpl.next_run_on || today();
      const ids: string[] = [];
      for (let i = 0; i < (args.p_count ?? 1); i++) {
        const dt = addDaysStr(base, i * (tpl.repeat_rule === "biweekly" ? 14 : tpl.repeat_rule === "daily" ? 1 : 7));
        const l = insertRow("loads", {
          org_id: tpl.org_id, load_number: nextNumber(tpl.org_id, "load", "L-"), customer_id: tpl.customer_id,
          status: tpl.driver_id ? "assigned" : "booked", equipment_type: tpl.equipment_type, income_source: tpl.income_source,
          rate_basis: tpl.rate_basis, linehaul_cents: tpl.linehaul_cents, fuel_surcharge_cents: tpl.fuel_surcharge_cents,
          loaded_miles: tpl.loaded_miles, empty_miles: tpl.empty_miles, commodity: tpl.commodity, weight_lbs: tpl.weight_lbs,
          truck_id: tpl.truck_id, trailer_id: tpl.trailer_id, template_id: tpl.id, notes: tpl.notes, driver_notes: tpl.driver_notes,
        });
        (tpl.stops ?? []).forEach((s: R, idx: number) => {
          const sd = addDaysStr(dt, Number(s.day_offset ?? 0));
          const hr = String(s.hour ?? 8).padStart(2, "0");
          insertRow("load_stops", { org_id: tpl.org_id, load_id: l.id, seq: idx + 1, type: s.type || "pickup", name: s.name, address: s.address, lat: s.lat, lng: s.lng, appt_start: `${sd}T${hr}:00:00Z` });
        });
        if (tpl.driver_id) insertRow("load_drivers", { org_id: tpl.org_id, load_id: l.id, driver_id: tpl.driver_id, role: "primary", truck_id: tpl.truck_id, trailer_id: tpl.trailer_id });
        ids.push(l.id);
      }
      tpl.next_run_on = addDaysStr(base, tpl.repeat_rule === "biweekly" ? 14 : 7);
      return ids;
    }
    case "truck_conflicts": {
      let tA = args.p_start as string | undefined;
      let tB = args.p_end as string | undefined;
      if ((!tA || !tB) && args.p_load) {
        const myStops = tableRows("load_stops").filter((s) => s.load_id === args.p_load);
        tA = tA || myStops.map((s) => s.appt_start || s.appt_end).filter(Boolean).sort()[0];
        tB = tB || myStops.map((s) => s.appt_end || s.appt_start).filter(Boolean).sort().pop();
      }
      if (!tA || !args.p_truck) return [];
      const endCheck = tB || tA;
      const excludeId = args.p_exclude ?? args.p_load ?? null;
      return tableRows("loads").filter((l) => l.truck_id === args.p_truck && l.id !== excludeId && !["delivered", "completed", "cancelled", "tonu"].includes(l.status)).filter((l) => {
        const stops = tableRows("load_stops").filter((s) => s.load_id === l.id);
        const a = stops.map((s) => s.appt_start || s.appt_end).filter(Boolean).sort()[0];
        const b = stops.map((s) => s.appt_end || s.appt_start).filter(Boolean).sort().pop();
        return a && b && a <= endCheck && b >= tA!;
      }).map((l) => {
        const stops = tableRows("load_stops").filter((s) => s.load_id === l.id);
        const a = stops.map((s) => s.appt_start || s.appt_end).filter(Boolean).sort()[0] ?? null;
        const b = stops.map((s) => s.appt_end || s.appt_start).filter(Boolean).sort().pop() ?? null;
        return { load_id: l.id, load_number: l.load_number, status: l.status, starts: a, ends: b };
      });
    }
    case "log_check_call":
      return insertRow("stop_events", { org_id: args.p_org, load_id: args.p_load, stop_id: args.p_stop || null, kind: "checked_call", occurred_at: new Date().toISOString(), source: "manual", lat: args.p_lat ?? null, lng: args.p_lng ?? null, note: args.p_note || "Check call completed", created_by: m?.id ?? null }).id;
    case "search_locations_autocomplete": {
      const q = String(args.p_q || "").toLowerCase();
      return tableRows("locations").filter((lo) => lo.org_id === args.p_org && (`${lo.name} ${lo.address?.city} ${lo.address?.state} ${lo.address?.line1}`).toLowerCase().includes(q)).slice(0, args.p_limit ?? 10).map((lo) => ({ ...lo, label: [lo.name, lo.address?.line1, lo.address?.city, lo.address?.state, lo.address?.zip].filter(Boolean).join(", ") }));
    }
    case "geofence_check": {
      const stops: R[] = [];
      for (const ld of tableRows("load_drivers").filter((x) => x.driver_id === args.p_driver && !x.rejected_at)) {
        const l = tableRows("loads").find((x) => x.id === ld.load_id && !["delivered", "completed", "cancelled", "tonu"].includes(x.status));
        if (!l) continue;
        for (const s of tableRows("load_stops").filter((x) => x.load_id === l.id && !x.arrived_at && x.lat != null && x.lng != null)) {
          const distM = Math.round(Math.hypot((s.lat - args.p_lat) * 111000, (s.lng - args.p_lng) * 85000));
          if (distM <= 800) stops.push({ stop_id: s.id, load_id: l.id, load_number: l.load_number, type: s.type, name: s.name, distance_m: distM });
        }
      }
      return stops;
    }
    case "build_settlement_full": {
      const id = rpcBuildSettlement(args.p_org, args.p_driver, args.p_start, args.p_end, args.p_notes, args.p_supersedes);
      if (args.p_include_fuel !== false) {
        const d = tableRows("drivers").find((x) => x.id === args.p_driver);
        const truckIds = new Set(tableRows("asset_assignments").filter((aa) => aa.driver_id === args.p_driver && !aa.ends_on).map((aa) => aa.truck_id));
        for (const f of tableRows("fuel_purchases").filter((x) => x.org_id === args.p_org && !x.settled_line_id && localDayOfTs(x.purchased_at) <= args.p_end && (x.driver_id === args.p_driver || (d?.employment_type === "owner_operator" && truckIds.has(x.truck_id))))) {
          const ln = insertRow("settlement_lines", { org_id: args.p_org, settlement_id: id, direction: "deduction", description: `Fuel · ${f.vendor || "Fuel card"} (${f.state})`, deduction_kind: "fuel", quantity: f.gallons, amount_cents: Number(f.total_cents) - Number(f.discount_cents ?? 0), calc_trace: { text: `${f.gallons} gal on ${localDayOfTs(f.purchased_at)}` } });
          f.settled_line_id = ln.id;
        }
        recalcSettlement(id);
      }
      return id;
    }
    case "build_staff_settlement": {
      const mb = tableRows("members").find((x) => x.id === args.p_member && x.org_id === args.p_org);
      if (!mb?.pay_profile_id) throw new Error("give this person a pay profile first");
      const stId = runRpc("build_commission_settlement", { p_org: args.p_org, p_member: args.p_member, p_start: args.p_start, p_end: args.p_end, p_notes: args.p_notes }) as string;
      const hrs = Number(args.p_hours ?? 0), days = Number(args.p_days ?? 0);
      for (const r of tableRows("pay_rules").filter((x) => x.pay_profile_id === mb.pay_profile_id)) {
        if (r.kind === "per_hour" && hrs > 0) {
          insertRow("settlement_lines", { org_id: args.p_org, settlement_id: stId, direction: "earning", description: `${hrs} hrs × ${formatUsdPlain(Number(r.rate_cents))}/hr`, pay_rule_id: r.id, quantity: hrs, unit_rate_cents: r.rate_cents, amount_cents: Math.round(hrs * Number(r.rate_cents)) });
        } else if (r.kind === "layover_flat" && days > 0) {
          insertRow("settlement_lines", { org_id: args.p_org, settlement_id: stId, direction: "earning", description: `${days} days × ${formatUsdPlain(Number(r.rate_cents))}/day`, pay_rule_id: r.id, quantity: days, unit_rate_cents: r.rate_cents, amount_cents: Math.round(days * Number(r.rate_cents)) });
        }
      }
      recalcSettlement(stId);
      return stId;
    }
    case "seed_starter_deductions": {
      const items = args.p_package === "company_basic"
        ? [["escrow", "Safety deposit escrow", 5000, null], ["insurance", "Health / disability contribution", 4500, null]]
        : [["insurance", "Occupational & physical damage insurance", 18500, null], ["eld", "ELD & compliance fee", 3500, null], ["escrow", "Maintenance escrow ($0.04/mi)", null, 4]];
      let n = 0;
      for (const [k, desc, amt, pm] of items as [string, string, number | null, number | null][]) {
        if (!tableRows("recurring_items").some((r) => r.driver_id === args.p_driver && r.kind === k && r.active)) {
          insertRow("recurring_items", { org_id: args.p_org, driver_id: args.p_driver, kind: k, direction: "deduction", description: desc, amount_cents: amt, per_mile_cents: pm, frequency: "weekly", starts_on: today(), active: true });
          n++;
        }
      }
      return n;
    }
    case "driver_pay_statements": {
      const did = currentDriverId();
      const sts = tableRows("settlements").filter((s) => s.driver_id === did && s.status !== "void").sort((a, b) => b.period_end.localeCompare(a.period_end));
      const yr = new Date().getFullYear() + "-01-01";
      const ytd = sts.filter((s) => s.status === "paid" && s.period_end >= yr).reduce((a, b) => a + Number(b.net_cents ?? 0), 0);
      return {
        driver_id: did, ytd_net_cents: ytd,
        statements: sts.map((s) => ({
          ...s,
          lines: tableRows("settlement_lines").filter((sl) => sl.settlement_id === s.id),
        })),
      };
    }
    case "driver_dispute_line": {
      const sl = tableRows("settlement_lines").find((x) => x.id === args.p_line);
      if (!sl) throw new Error("line not found");
      sl.disputed = true; sl.dispute_note = args.p_note;
      return insertRow("settlement_disputes", { org_id: sl.org_id, settlement_id: sl.settlement_id, settlement_line_id: sl.id, driver_id: currentDriverId(), reason: args.p_note, status: "open" }).id;
    }
    case "resolve_settlement_dispute": {
      const sd = tableRows("settlement_disputes").find((x) => x.id === args.p_id);
      if (sd) {
        sd.status = args.p_status; sd.resolution_note = args.p_note || null; sd.resolved_at = new Date().toISOString();
        const sl = tableRows("settlement_lines").find((x) => x.id === sd.settlement_line_id);
        if (sl && args.p_status === "resolved") sl.disputed = false;
      }
      return null;
    }
    case "driver_set_language": {
      const d = tableRows("drivers").find((x) => x.id === currentDriverId());
      if (d) d.preferred_language = args.p_lang || "en";
      return null;
    }
    case "driver_scorecards": {
      return tableRows("drivers").filter((d) => d.org_id === args.p_org && !d.archived_at).map((d) => {
        const myLoads = tableRows("loads").filter((l) => l.org_id === args.p_org && !["draft", "cancelled"].includes(l.status) && tableRows("load_drivers").some((ld) => ld.load_id === l.id && ld.driver_id === d.id && !ld.rejected_at));
        const rev = myLoads.reduce((a, l) => a + loadRevenueCents(l), 0);
        const mi = myLoads.reduce((a, l) => a + Number(l.loaded_miles ?? 0), 0);
        const empMi = myLoads.reduce((a, l) => a + Number(l.empty_miles ?? 0), 0);
        const totMi = mi + empMi;
        const myStops = tableRows("load_stops").filter((s) => myLoads.some((l) => l.id === s.load_id));
        const apptStops = myStops.filter((s) => s.arrived_at && s.appt_end);
        const onTime = apptStops.filter((s) => s.arrived_at <= s.appt_end).length;
        const onTimePct = apptStops.length ? Math.round((onTime / apptStops.length) * 100) : 100;
        const detMins = myStops.filter((s) => s.arrived_at && s.departed_at).map((s) => {
          const st = Math.max(Date.parse(s.arrived_at), s.appt_start ? Date.parse(s.appt_start) : 0);
          return Math.max(Math.floor((Date.parse(s.departed_at) - st) / 60000) - Number(s.free_time_min ?? 0), 0);
        });
        const avgDet = detMins.length ? Math.round(detMins.reduce((a, b) => a + b, 0) / detMins.length) : 0;
        const compRows = rpcComplianceDue(args.p_org, 30).filter((c) => c.subject_kind === "driver" && c.subject_id === d.id);
        const expOver = compRows.filter((c) => ["overdue", "missing"].includes(c.status)).length;
        const expSoon = compRows.filter((c) => c.status === "due_soon").length;
        const fuelGallons = tableRows("fuel_purchases").filter((f) => f.driver_id === d.id && Number(f.gallons ?? 0) > 0).reduce((a, f) => a + Number(f.gallons ?? 0), 0);
        const mpg = fuelGallons > 0 && totMi > 0 ? Math.round((totMi / fuelGallons) * 100) / 100 : 6.7;
        const score = Math.round(Math.min(100, Math.max(0, onTimePct * 0.6 + Math.max(0, 25 - expOver * 12.5 - expSoon * 5) + Math.min(15, myLoads.length * 3))));
        return {
          driver_id: d.id,
          driver_name: `${d.first_name} ${d.last_name}`.trim(),
          employment_type: d.employment_type ?? "company_driver",
          paid_outside_payroll: Boolean(d.paid_outside_payroll),
          loads_count: myLoads.length,
          loaded_miles: mi,
          empty_miles: empMi,
          total_miles: totMi,
          revenue_cents: rev,
          profit_cents: Math.round(rev * 0.34),
          rpm_cents: totMi > 0 ? Math.round(rev / totMi) : 0,
          on_time_pct: onTimePct,
          avg_detention_min: avgDet,
          mpg,
          compliance_overdue: expOver,
          compliance_due_soon: expSoon,
          score,
        };
      });
    }
    case "odometer_reconciliation": {
      const [qStart, qEnd] = quarterRange(args.p_quarter);
      const trucks = tableRows("assets").filter((a) => a.org_id === args.p_org && a.kind === "truck" && !a.archived_at && (!args.p_truck || a.id === args.p_truck));
      return trucks.map((t) => {
        const odos = tableRows("odometer_readings").filter((o) => o.asset_id === t.id && o.read_on >= qStart && o.read_on <= qEnd).sort((a, b) => a.read_on.localeCompare(b.read_on));
        const odoStart = odos.length ? Number(odos[0].miles) : null;
        const odoEnd = odos.length ? Number(odos[odos.length - 1].miles) : null;
        const odoDelta = odoStart != null && odoEnd != null && odos.length >= 2 ? odoEnd - odoStart : null;
        const stMi = Math.round(tableRows("load_state_miles").filter((s) => s.truck_id === t.id && (s.traveled_on || localDayOfTs(s.created_at)) >= qStart && (s.traveled_on || localDayOfTs(s.created_at)) <= qEnd).reduce((a, b) => a + Number(b.miles ?? 0), 0));
        const variance = odoDelta == null ? null : Math.round(odoDelta - stMi);
        const needs = odoStart == null || odoEnd == null || odos.length < 2 || (variance != null && Math.abs(variance) > Math.max(50, 0.05 * (odoDelta ?? 0)));
        return { truck_id: t.id, unit_number: t.unit_number, odo_start: odoStart, odo_end: odoEnd, odometer_miles: odoDelta, recorded_state_miles: stMi, variance_miles: variance, needs_reconciliation: needs };
      });
    }
    case "ops_map_details": {
      const activeIds = new Set(tableRows("loads").filter((l) => l.org_id === args.p_org && ["accepted", "en_route_pickup", "at_pickup", "in_transit", "at_delivery"].includes(l.status)).map((l) => l.id));
      return {
        stops: tableRows("load_stops").filter((s) => activeIds.has(s.load_id)).map((s) => ({
          ...s, load_number: tableRows("loads").find((l) => l.id === s.load_id)?.load_number,
          geofence_m: (s.location_id ? tableRows("locations").find((x) => x.id === s.location_id)?.geofence_m : null) ?? 300,
        })),
        recent_events: tableRows("stop_events").filter((e) => e.org_id === args.p_org).slice(-25).reverse(),
      };
    }
    case "integration_status":
      return tableRows("org_integrations").filter((x) => x.org_id === args.p_org).map((x) => ({
        id: x.id, provider: x.provider, status: x.status, connected: x.status === "connected",
        external_name: x.external_name, settings: x.settings ?? {}, last_sync_at: x.last_sync_at ?? null, last_error: x.last_error ?? null,
      }));
    case "save_integration_settings": {
      const hit = tableRows("org_integrations").find((x) => x.org_id === args.p_org && x.provider === args.p_provider);
      if (hit) hit.settings = { ...(hit.settings ?? {}), ...(args.p_settings ?? {}) };
      else insertRow("org_integrations", { org_id: args.p_org, provider: args.p_provider, status: "disconnected", settings: args.p_settings ?? {} });
      return null;
    }
    case "disconnect_integration": {
      const hit = tableRows("org_integrations").find((x) => x.org_id === args.p_org && x.provider === args.p_provider);
      if (hit) { hit.status = "disconnected"; hit.encrypted_credentials = null; hit.last_error = null; }
      return null;
    }
    case "ensure_inbound_address": {
      let row = tableRows("inbound_addresses").find((x) => x.org_id === args.p_org);
      if (!row) row = insertRow("inbound_addresses", { org_id: args.p_org, alias_local: "millerfreight", address: "docs+millerfreight@inbound.haulcheck.com", trusted_senders: [], auto_route: "auto", active: true });
      return row;
    }
    case "subscription_summary": {
      const s = tableRows("subscriptions").find((x) => x.org_id === args.p_org);
      const trucks = tableRows("assets").filter((a) => a.org_id === args.p_org && a.kind === "truck" && !a.archived_at).length;
      return { plan: s?.plan ?? "trial", status: s?.status ?? "trialing", truck_limit: s?.truck_limit ?? 50, billable_trucks: trucks, trial_ends_at: s?.trial_ends_at ?? null, current_period_end: s?.current_period_end ?? null };
    }
    case "copilot_org_snapshot": {
      const moneyOk = demoHasPerm(args.p_org, "view_money");
      const o = tableRows("organizations").find((x) => x.id === args.p_org);
      const act = rpcActionRequired(args.p_org);
      const invs = moneyOk ? (runRpc("invoice_reminder_candidates", { p_org: args.p_org }) as R[]) : [];
      const activeLoads = tableRows("loads").filter((l) => l.org_id === args.p_org && ["booked", "assigned", "accepted", "en_route_pickup", "at_pickup", "in_transit", "at_delivery"].includes(l.status)).map((l) => {
        const c = tableRows("customers").find((x) => x.id === l.customer_id);
        const stops = tableRows("load_stops").filter((s) => s.load_id === l.id && !s.departed_at).sort((a, b) => a.seq - b.seq);
        const lds = tableRows("load_drivers").filter((ld) => ld.load_id === l.id && !ld.rejected_at).map((ld) => {
          const d = tableRows("drivers").find((x) => x.id === ld.driver_id);
          return d ? `${d.first_name} ${d.last_name}`.trim() : "";
        }).filter(Boolean);
        const car = l.carrier_id ? tableRows("carriers").find((x) => x.id === l.carrier_id) : null;
        return { id: l.id, load_number: l.load_number, status: l.status, customer: c?.name, loaded_miles: l.loaded_miles, next_stop: stops[0]?.name || [stops[0]?.address?.city, stops[0]?.address?.state].filter(Boolean).join(", "), drivers: lds.length ? lds : car ? [`Carrier: ${car.name}`] : [] };
      });
      const ready = moneyOk ? tableRows("loads").filter((l) => l.org_id === args.p_org && ["delivered", "completed", "tonu"].includes(l.status) && ["not_ready", "ready"].includes(l.billing_status)).slice(0, 8).map((l) => ({ id: l.id, load_number: l.load_number, customer: tableRows("customers").find((c) => c.id === l.customer_id)?.name, total_cents: loadTotal(l) })) : [];
      return {
        role: m?.role ?? "owner", route: args.p_route ?? null,
        org: { id: o?.id, name: o?.name, trucks: tableRows("assets").filter((a) => a.org_id === args.p_org && a.kind === "truck" && !a.archived_at).length, drivers: tableRows("drivers").filter((d) => d.org_id === args.p_org && !d.archived_at).length, inbox_pending: tableRows("document_extractions").filter((e) => e.org_id === args.p_org && ["needs_review", "failed"].includes(e.status)).length },
        counts: {
          action_required: act.length,
          active_loads: activeLoads.length,
          overdue_invoices: invs.length,
          ready_to_invoice: ready.length,
          expiring_items: rpcComplianceDue(args.p_org, 30).length,
        },
        trailing_cpm_usd: moneyOk ? 1.82 : null,
        action_required: act.slice(0, 10),
        active_loads: activeLoads,
        overdue_invoices: invs.slice(0, 6).map((r) => ({
          id: r.invoice_id,
          number: r.number,
          customer: r.customer_name,
          due_on: r.due_on,
          days_overdue: r.days_overdue,
          balance_cents: r.balance_cents,
          emails: r.emails,
        })),
        ready_to_invoice: ready,
        focus: args.p_entity_id ? (tableRows("loads").find((l) => l.id === args.p_entity_id) || (moneyOk ? tableRows("invoices").find((i) => i.id === args.p_entity_id) : null) || null) : null,
      };
    }
    case "copilot_find_drivers": {
      return tableRows("drivers").filter((d) => d.org_id === args.p_org && !d.archived_at && !d.dispatch_blocked).map((d) => {
        const aa = tableRows("asset_assignments").find((x) => x.driver_id === d.id && !x.ends_on);
        const trk = aa ? tableRows("assets").find((a) => a.id === aa.truck_id) : null;
        const busyLoads = tableRows("load_drivers").filter((ld) => ld.driver_id === d.id && !ld.rejected_at).map((ld) => tableRows("loads").find((l) => l.id === ld.load_id && ["en_route_pickup", "at_pickup", "in_transit", "at_delivery"].includes(l.status))?.load_number).filter(Boolean);
        const ov = rpcComplianceDue(args.p_org, 30).filter((c) => c.subject_kind === "driver" && c.subject_id === d.id && c.status === "overdue").length;
        return { driver_id: d.id, driver_name: `${d.first_name} ${d.last_name}`.trim(), employment_type: d.employment_type, terminal: d.terminal ?? null, haul_scope: d.haul_scope ?? null, conflicts: busyLoads, conflict_count: busyLoads.length, compliance_overdue: ov, truck: trk ? { id: trk.id, unit_number: trk.unit_number, status: trk.status } : null };
      });
    }
    case "copilot_evaluate_load": {
      const totMi = Number(args.p_loaded_miles ?? 0) + Number(args.p_empty_miles ?? 0);
      const rev = Number(args.p_revenue_cents ?? 0);
      const rpm = totMi > 0 ? Math.round(((rev / 100) / totMi) * 100) / 100 : null;
      const cpm = 1.82;
      const estCost = Math.round(totMi * cpm * 100);
      const verdict = rpm == null ? "unknown" : rpm >= cpm + 0.5 ? "strong" : rpm >= cpm + 0.1 ? "acceptable" : rpm >= cpm ? "thin" : "below_cost";
      return { revenue_cents: rev, total_miles: totMi, all_in_rpm_usd: rpm, loaded_rpm_usd: rpm, fleet_cpm_usd: cpm, estimated_cost_cents: estCost, estimated_profit_cents: rev - estCost, verdict };
    }
    default:
      throw new Error(`Demo RPC not wired: ${fn}`);
  }
}

// ---- Storage preview blobs & Ask Haulcheck ---------------------------------

const docBlobs = new Map<string, string>();

function makePreviewUrl(path: string): string {
  const existing = docBlobs.get(path);
  if (existing) return existing;
  const doc = tableRows("documents").find((d) => d.storage_path === path);
  const load = doc?.load_id ? tableRows("loads").find((l) => l.id === doc.load_id) : null;
  const stops = load ? tableRows("load_stops").filter((s) => s.load_id === load.id).sort((a, b) => a.seq - b.seq) : [];
  const cust = load ? tableRows("customers").find((c) => c.id === load.customer_id) : null;
  const title = doc?.file_name || path.split("/").pop() || "Document";
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:28px;background:#f4f2ec;color:#11233d}
    .sheet{max-width:680px;margin:0 auto;background:#fff;border:1px solid #d7d2c8;border-radius:8px;padding:28px;box-shadow:0 4px 16px rgba(17,35,61,.06)}
    .top{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #11233d;padding-bottom:14px;margin-bottom:18px}
    h1{font-size:18px;margin:0} .mut{color:#5b6778;font-size:13px}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:14px 0}
    .box{border:1px solid #e4e0d8;border-radius:6px;padding:10px 12px;font-size:13px}
    .rate{background:#f7f5f0;padding:12px 14px;border-radius:6px;font-weight:700;font-size:16px;display:flex;justify-content:space-between;margin-top:16px}
  </style></head><body><div class="sheet">
    <div class="top"><div><h1>${cust?.name || "Summit Logistics"}</h1><div class="mut">${title}</div></div>
    <div style="text-align:right"><b>${load?.load_number || "SL-448812"}</b><div class="mut">MC-664201 · Carrier: Miller Freight LLC</div></div></div>
    ${stops.length ? stops.map((s) => `<div class="box" style="margin-bottom:10px"><b>Stop ${s.seq} (${s.type.toUpperCase()})</b><br>${s.name || ""}<br>${[s.address?.line1, s.address?.city, s.address?.state, s.address?.zip].filter(Boolean).join(", ")}</div>`).join("") : `
    <div class="grid"><div class="box"><b>Pickup (Stop 1)</b><br>Midwest Paper Co Distribution Center<br>6500 W 65th St, Chicago, IL 60638<br>Ref: PU55102</div>
    <div class="box"><b>Delivery (Stop 2)</b><br>Cardinal Plastics Warehouse #4<br>2100 Logistics Dr, Columbus, OH 43219<br>Ref: DL88310</div></div>`}
    <div class="box"><b>Commodity & Equipment:</b> ${load?.commodity || "Paper goods"} · ${load?.weight_lbs || 38500} lbs · Dry van · 465 loaded miles<br><span class="mut">Seal required. Driver check call at pickup and delivery.</span></div>
    <div class="rate"><span>Agreed Carrier Rate</span><span>${load ? formatUsdPlain(loadTotal(load)) : "$2,060.00"}</span></div>
  </div></body></html>`;
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  docBlobs.set(path, url);
  return url;
}

const GEO_HUBS: [string, string, number, number, string][] = [
  ["Indianapolis", "IN", 39.7684, -86.1581, "46241"],
  ["Chicago", "IL", 41.8781, -87.6298, "60638"],
  ["Columbus", "OH", 39.9612, -82.9988, "43219"],
  ["Louisville", "KY", 38.2527, -85.7585, "40213"],
  ["Nashville", "TN", 36.1627, -86.7816, "37210"],
  ["Atlanta", "GA", 33.749, -84.388, "30336"],
  ["Memphis", "TN", 35.1495, -90.049, "38118"],
  ["St. Louis", "MO", 38.627, -90.1994, "63110"],
  ["Detroit", "MI", 42.3314, -83.0458, "48209"],
  ["Cincinnati", "OH", 39.1031, -84.512, "45246"],
  ["Kansas City", "MO", 39.0997, -94.5786, "64120"],
  ["Pittsburgh", "PA", 40.4406, -79.9959, "15205"],
  ["Charlotte", "NC", 35.2271, -80.8431, "28208"],
  ["Dallas", "TX", 32.7767, -96.797, "75212"],
  ["Houston", "TX", 29.7604, -95.3698, "77029"],
  ["Fort Wayne", "IN", 41.0793, -85.1394, "46803"],
  ["Jacksonville", "FL", 30.3322, -81.6557, "32220"],
  ["Laredo", "TX", 27.5306, -99.4803, "78045"],
  ["Phoenix", "AZ", 33.4484, -112.074, "85043"],
  ["Denver", "CO", 39.7392, -104.9903, "80216"],
];

function demoRouteGeometry(waypoints: { lat: number; lng: number }[]) {
  if (waypoints.length < 2) return { provider: "none", coordinates: [], distance_miles: 0, duration_minutes: 0 };
  const coords: [number, number][] = [];
  let miles = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i], b = waypoints[i + 1];
    const segMi = Math.hypot((b.lat - a.lat) * 69, (b.lng - a.lng) * 53) * 1.15;
    miles += segMi;
    const steps = 14;
    // Slight natural highway bend perpendicular to leg so routes visually curve along interstate corridors
    const dx = b.lng - a.lng, dy = b.lat - a.lat;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len;
    const bend = Math.min(0.28, len * 0.07) * (i % 2 === 0 ? 1 : -1);
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const arch = Math.sin(t * Math.PI) * bend;
      coords.push([
        Math.round((a.lat + dy * t + ny * arch) * 10000) / 10000,
        Math.round((a.lng + dx * t + nx * arch) * 10000) / 10000,
      ]);
    }
  }
  const last = waypoints[waypoints.length - 1];
  coords.push([last.lat, last.lng]);
  return {
    provider: "highway_corridor",
    coordinates: coords,
    distance_miles: Math.round(miles * 10) / 10,
    duration_minutes: Math.round((miles / 58) * 60),
  };
}

function demoCopilot(body: R) {
  const question = String(body?.question || "").trim();
  const q = question.toLowerCase();
  const orgId = body?.org_id || ORG;
  const snap = runRpc("copilot_org_snapshot", { p_org: orgId, p_route: body?.page || null, p_entity_id: body?.entity_id || null }) as R;
  const actions: R[] = [];
  const links: { label: string; route: string }[] = [];

  // 1. Check pasted rate-con / load offer text OR rate evaluation ($ + miles)
  const moneyM = question.match(/\$([\d,]+(?:\.\d{1,2})?)/);
  const miM = question.match(/([\d,]+)\s*(?:loaded\s*)?mi/i);
  const laneM = question.match(/([A-Za-z .]+,\s*[A-Z]{2})\s*(?:to|->|→|-)\s*([A-Za-z .]+,\s*[A-Z]{2})/);
  if (moneyM && miM) {
    const revCents = Math.round(Number(moneyM[1].replace(/,/g, "")) * 100);
    const miles = Number(miM[1].replace(/,/g, ""));
    const ev = runRpc("copilot_evaluate_load", { p_org: orgId, p_revenue_cents: revCents, p_loaded_miles: miles, p_empty_miles: Number(body?.empty_miles ?? 0) }) as R;
    actions.push({
      kind: "evaluate_load",
      label: `Rate Check: $${ev.all_in_rpm_usd}/mi (${String(ev.verdict).replace("_", " ").toUpperCase()})`,
      summary: `Est. cost ${formatUsdPlain(ev.estimated_cost_cents)} (@ $${ev.fleet_cpm_usd}/mi fleet CPM) → est. profit ${formatUsdPlain(ev.estimated_profit_cents)}`,
      route: "#/load",
      payload: ev,
    });
    if (laneM || q.includes("create") || q.includes("draft") || q.includes("book")) {
      const puParts = (laneM?.[1] || "Chicago, IL").split(",");
      const delParts = (laneM?.[2] || "Atlanta, GA").split(",");
      actions.push({
        kind: "create_load_draft",
        label: "Create Load Draft",
        summary: `${puParts[0].trim()}, ${puParts[1]?.trim() || ""} → ${delParts[0].trim()}, ${delParts[1]?.trim() || ""} · ${formatUsdPlain(revCents)} · ${miles} mi`,
        route: "#/load",
        payload: {
          customer_name: "Summit Logistics",
          linehaul_cents: revCents,
          fuel_surcharge_cents: 0,
          loaded_miles: miles,
          equipment_type: q.includes("reefer") ? "reefer" : "dry_van",
          stops: [
            { type: "pickup", name: `${puParts[0].trim()} Shipper`, city: puParts[0].trim(), state: (puParts[1] || "IL").trim(), appt_start: new Date(Date.now() + 86400000).toISOString() },
            { type: "delivery", name: `${delParts[0].trim()} Receiver`, city: delParts[0].trim(), state: (delParts[1] || "GA").trim(), appt_start: new Date(Date.now() + 2 * 86400000).toISOString() },
          ],
        },
      });
    }
    return {
      answer: `At ${formatUsdPlain(revCents)} for ${miles} miles ($${ev.all_in_rpm_usd}/mi), this load is **${String(ev.verdict).replace("_", " ")}** compared to Miller Freight's trailing cost of $${ev.fleet_cpm_usd}/mi. Estimated profit before broker fees is ${formatUsdPlain(ev.estimated_profit_cents)}.`,
      links: [{ label: "Open New Load", route: "#/load" }],
      actions,
    };
  }

  // 2. Driver recommendation & conflict check
  if (/\b(driver|assign|who|available|cover|dispatch|schedule)\b/.test(q)) {
    const drivers = runRpc("copilot_find_drivers", { p_org: orgId, p_start: new Date().toISOString() }) as R[];
    const unassigned = (snap.active_loads ?? []).find((l: R) => !l.drivers?.length) || (snap.active_loads ?? [])[0];
    const best = drivers.find((d: R) => d.conflict_count === 0 && d.compliance_overdue === 0) || drivers[0];
    if (best && unassigned) {
      actions.push({
        kind: "assign_driver_draft",
        label: `Assign ${best.driver_name} to ${unassigned.load_number}`,
        summary: `${best.conflict_count === 0 ? "0 schedule conflicts" : best.conflict_count + " conflict(s)"} · Truck ${best.truck?.unit_number || "unassigned"}`,
        route: `#/load?id=${unassigned.id}`,
        payload: { load_id: unassigned.id, load_number: unassigned.load_number, driver_id: best.driver_id, driver_name: best.driver_name, truck_id: best.truck?.id || null, truck_unit: best.truck?.unit_number || null },
      });
    }
    links.push({ label: "Open Dispatch Board", route: "#/dispatch" });
    return {
      answer: best
        ? `**${best.driver_name}**${best.truck ? ` (Truck ${best.truck.unit_number})` : ""} is your cleanest match with ${best.conflict_count} active conflict(s) and ${best.compliance_overdue} overdue compliance items.${unassigned ? ` Load **${unassigned.load_number}** (${unassigned.next_stop || "scheduled"}) is ready to cover.` : ""}`
        : "Open Dispatch Board to review current driver availability.",
      links,
      actions,
    };
  }

  // 3. Overdue invoices & collection reminder staging
  if (/\b(overdue|invoice|collect|paid|money|ar|factor|remind)\b/.test(q)) {
    const od = (snap.overdue_invoices ?? [])[0];
    if (od) {
      actions.push({
        kind: "send_email_draft",
        label: `Stage Reminder for ${od.number}`,
        summary: `To ${(od.emails || []).join(", ") || od.customer} · ${formatUsdPlain(od.balance_cents)} (${od.days_overdue} days overdue)`,
        route: `#/invoice?id=${od.id}`,
        payload: {
          kind: "reminder",
          invoice_id: od.id,
          customer_id: od.customer_id,
          to: od.emails?.length ? od.emails : ["ap@example.com"],
          subject: `Friendly payment reminder · Invoice ${od.number} (${formatUsdPlain(od.balance_cents)})`,
          body: `Hi ${od.customer} AP team,\n\nSharing a friendly reminder regarding open Invoice ${od.number} due ${od.due_on} for ${formatUsdPlain(od.balance_cents)}. You can view and download the full PDF packet (Invoice, Rate Confirmation, and signed POD) using your customer portal link below.\n\nThank you,\nMiller Freight LLC`,
        },
      });
    }
    return {
      answer: `You have **${snap.counts?.overdue_invoices ?? 0} overdue invoice(s)** and **${snap.counts?.ready_to_invoice ?? 0} delivered load(s) ready to bill**.${od ? ` Oldest open balance is ${od.number} (${od.customer}, ${formatUsdPlain(od.balance_cents)} — ${od.days_overdue} days late).` : ""}`,
      links: [{ label: "Open Invoices", route: "#/invoices" }],
      actions,
    };
  }

  // 4. Contextual morning briefing / general guidance
  const hits = searchHelp(question);
  if (hits.length) {
    const top = hits[0];
    return {
      answer: `${top.title}\n\n${top.body.join(" ")}`,
      links: top.link ? [{ label: top.link[0], route: top.link[1] }] : [{ label: "Operations Command", route: "#/ops" }],
      actions: [],
    };
  }

  return {
    answer: `**Miller Freight LLC live pulse:** ${snap.counts?.active_loads ?? 0} active loads, ${snap.counts?.action_required ?? 0} items needing attention, ${snap.counts?.overdue_invoices ?? 0} overdue invoice(s), and ${snap.org?.inbox_pending ?? 0} file(s) waiting in Inbox. Ask me to **check a load rate** (e.g. "$2,400 for 620 mi Chicago, IL to Atlanta, GA"), **find an available driver**, or **stage a payment reminder**.`,
    links: [
      { label: "Operations Command", route: "#/ops" },
      { label: "Dispatch Board", route: "#/dispatch" },
      { label: "Open Inbox", route: "#/inbox" },
    ],
    actions: [
      { kind: "navigate", label: "Review Pending Inbox", summary: `${snap.org?.inbox_pending ?? 0} AI extractions waiting review`, route: "#/inbox", payload: {} },
    ],
  };
}

// ---- Exported Supabase-compatible client -----------------------------------

export function createDemoClient() {
  return {
    from(table: string) {
      return new DemoQuery(table);
    },
    async rpc(fn: string, args: R = {}): Promise<Res> {
      try {
        return { data: runRpc(fn, args), error: null };
      } catch (e) {
        return { data: null, error: { message: (e as Error).message } };
      }
    },
    auth: {
      async getSession() {
        return { data: { session: makeSession(activeRole) }, error: null };
      },
      async getUser() {
        const s = makeSession(activeRole);
        return { data: { user: s?.user ?? null }, error: null };
      },
      onAuthStateChange(cb: AuthCb) {
        listeners.add(cb);
        queueMicrotask(() => cb("INITIAL_SESSION", makeSession(activeRole)));
        return { data: { subscription: { unsubscribe: () => listeners.delete(cb) } } };
      },
      async signInWithPassword({ email }: { email: string; password?: string }) {
        const role: DemoRole = /driver|jake/i.test(email) ? "driver" : /dispatch|rachel/i.test(email) ? "dispatcher" : /account|maya/i.test(email) ? "accountant" : "owner";
        switchDemoRole(role);
        return { data: { session: makeSession(role), user: makeSession(role)!.user }, error: null };
      },
      async signUp({ email }: { email: string; password?: string }) {
        const role: DemoRole = /driver|jake/i.test(email) ? "driver" : /dispatch|rachel/i.test(email) ? "dispatcher" : /account|maya/i.test(email) ? "accountant" : "owner";
        switchDemoRole(role);
        return { data: { session: makeSession(role), user: makeSession(role)!.user }, error: null };
      },
      async signInWithOtp(_opts: { email: string }) {
        return { data: {}, error: null };
      },
      async verifyOtp({ email, token }: { email: string; token: string; type?: string }) {
        if (!token || token.trim().length < 6) return { data: { session: null, user: null }, error: { message: "Enter the 6-digit code." } };
        const role: DemoRole = /driver|jake/i.test(email) ? "driver" : /dispatch|rachel/i.test(email) ? "dispatcher" : /account|maya/i.test(email) ? "accountant" : "owner";
        switchDemoRole(role);
        return { data: { session: makeSession(role), user: makeSession(role)!.user }, error: null };
      },
      async signOut() {
        activeRole = null;
        try {
          localStorage.removeItem("haulcheck.session");
          localStorage.setItem("haulcheck.demo_signed_out", "1");
        } catch { /* ignore */ }
        emitAuth("SIGNED_OUT");
        return { error: null };
      },
    },
    storage: {
      from(_bucket: string) {
        return {
          async upload(path: string, file: Blob) {
            docBlobs.set(path, URL.createObjectURL(file));
            return { data: { path }, error: null };
          },
          async remove(paths: string[]) {
            for (const p of paths) docBlobs.delete(p);
            return { data: [], error: null };
          },
          async createSignedUrl(path: string) {
            return { data: { signedUrl: makePreviewUrl(path) }, error: null };
          },
          async download(path: string) {
            try {
              const blob = await (await fetch(makePreviewUrl(path))).blob();
              return { data: blob, error: null };
            } catch (e) {
              return { data: null, error: { message: (e as Error).message } };
            }
          },
        };
      },
    },
    functions: {
      async invoke(name: string, opts?: { body?: R }): Promise<Res> {
        const body = opts?.body ?? {};
        try {
          if (name === "ask-haulcheck") {
            return { data: demoCopilot(body), error: null };
          }
          if (name === "extract-ratecon") {
            const ex = tableRows("document_extractions").find((x) => x.id === body.extraction_id);
            if (ex && ex.status === "queued") ex.status = "needs_review";
            return { data: { id: ex?.id ?? null, status: "ok" }, error: null };
          }
          if (name === "fmcsa-lookup") {
            const mc = String(body.mc_number ?? "").replace(/\D/g, "");
            const dot = String(body.dot_number ?? "").replace(/\D/g, "");
            if (!mc && !dot) return { data: null, error: { message: "Provide MC or DOT number" } };
            const cust = body.customer_id ? tableRows("customers").find((c) => c.id === body.customer_id) : null;
            const car = body.carrier_id ? tableRows("carriers").find((c) => c.id === body.carrier_id) : null;
            const target = cust || car;
            const summary = {
              verified: mc !== "000000",
              status: mc === "000000" ? "not_authorized" : "authorized",
              source: "fmcsa_demo",
              mc_number: mc || "664201",
              dot_number: dot || target?.dot_number || "2188492",
              legal_name: target?.name?.toUpperCase() || `VERIFIED ENTITY ${mc || dot} LLC`,
              safety_rating: "Satisfactory",
              oos_date: null,
              bipd_insurance_on_file: "$1,000,000",
              checked_at: new Date().toISOString(),
            };
            if (cust) {
              cust.fmcsa_status = summary.status;
              cust.fmcsa_verified_at = summary.checked_at;
              cust.fmcsa_data = summary;
              if (mc && !cust.mc_number) cust.mc_number = `MC-${mc}`;
              if (dot && !cust.dot_number) cust.dot_number = dot;
            } else if (car) {
              car.authority_status = summary.status;
              car.fmcsa_verified_at = summary.checked_at;
              car.fmcsa_data = summary;
              if (mc && !car.mc_number) car.mc_number = `MC-${mc}`;
              if (dot && !car.dot_number) car.dot_number = dot;
            } else if (body.org_id) {
              const o = tableRows("organizations").find((x) => x.id === body.org_id);
              if (o) o.fmcsa_data = summary;
            }
            return { data: summary, error: null };
          }
          if (name === "send-email") {
            const to: string[] = (Array.isArray(body.to) ? body.to : [body.to]).filter(Boolean);
            const orgId = body.org_id || ORG;
            if (body.kind === "reminder" && body.customer_id) {
              const c = tableRows("customers").find((x) => x.id === body.customer_id);
              if (c?.reminders_opt_out_at) return { data: null, error: { message: "Customer opted out of payment reminders" } };
            }
            let portalUrl: string | null = null;
            if (body.customer_id && (body.kind === "reminder" || body.kind === "portal_invite")) {
              const pl = runRpc("create_portal_link", { p_org: orgId, p_customer: body.customer_id, p_days: 30 }) as R;
              portalUrl = `${location.origin}/#/portal?t=${pl.token}`;
            }
            const log = insertRow("outbound_emails", {
              org_id: orgId, kind: body.kind || "invoice", to_emails: to, subject: body.subject || "Haulcheck email",
              body_preview: String(body.body || "").slice(0, 200), provider: "demo_mailer", status: "sent",
              sent_at: new Date().toISOString(), related_id: body.invoice_id || body.load_id || null,
            });
            if (body.kind === "reminder" && body.invoice_id) runRpc("mark_invoice_reminded", { p_invoice: body.invoice_id });
            return { data: { id: log.id, sent: true, provider: "demo_mailer", portal_url: portalUrl }, error: null };
          }
          if (name === "inbound-email") {
            const exId = runRpc("queue_document", {
              p_org: body.org_id || ORG,
              p_kind: body.kind || "rate_con",
              p_storage_path: `${body.org_id || ORG}/inbound/${Date.now()}_${body.file_name || "Inbound_Doc.pdf"}`,
              p_file_name: body.file_name || "Inbound_RateCon.pdf",
              p_mime: "application/pdf",
              p_size: 142000,
              p_sha256: null,
            });
            return { data: { accepted: 1, queued: [{ file_name: body.file_name || "Inbound_RateCon.pdf", kind: body.kind || "rate_con", extraction_id: exId }] }, error: null };
          }
          if (name === "integrations-sync") {
            const orgId = body.org_id || ORG;
            const prov = String(body.provider || "").toLowerCase();
            let row = tableRows("org_integrations").find((x) => x.org_id === orgId && x.provider === prov);
            if (!row) row = insertRow("org_integrations", { org_id: orgId, provider: prov, status: "disconnected", settings: {} });
            if (body.action === "auth_url") {
              if (["efs", "wex", "comdata", "tcs", "truckstop"].includes(prov)) {
                return { data: { mode: "api_key", provider: prov, required_fields: prov === "truckstop" ? ["integration_id", "api_key"] : ["api_key", "account_number"] }, error: null };
              }
              row.status = "connected"; row.external_name = `${prov.toUpperCase()} Sandbox Account`; row.last_sync_at = new Date().toISOString();
              return { data: { mode: "demo_connected", provider: prov, connected: true }, error: null };
            }
            if (body.action === "search_loads") {
              return {
                data: {
                  loads: [
                    { external_id: "TS-98412", origin_city: body.origin_state ? `City in ${body.origin_state}` : "Chicago", origin_state: body.origin_state || "IL", dest_city: body.dest_state ? `Hub in ${body.dest_state}` : "Atlanta", dest_state: body.dest_state || "GA", equipment_type: body.equipment_type || "dry_van", loaded_miles: 716, weight_lbs: 39400, rate_cents: 245000, broker_name: "Summit Logistics LLC", broker_mc: "884120", pickup_date: today() },
                    { external_id: "TS-98439", origin_city: "Indianapolis", origin_state: body.origin_state || "IN", dest_city: "Dallas", dest_state: body.dest_state || "TX", equipment_type: body.equipment_type || "reefer", loaded_miles: 882, weight_lbs: 41200, rate_cents: 298000, broker_name: "Lakeshore Freight Inc", broker_mc: "772910", pickup_date: today() },
                    { external_id: "TS-98455", origin_city: "Columbus", origin_state: body.origin_state || "OH", dest_city: "Charlotte", dest_state: body.dest_state || "NC", equipment_type: body.equipment_type || "flatbed", loaded_miles: 432, weight_lbs: 44100, rate_cents: 176000, broker_name: "Blue Ridge Carriers", broker_mc: "663412", pickup_date: today() },
                  ],
                },
                error: null,
              };
            }
            if (body.action === "connect_api_key") {
              row.status = "connected"; row.external_name = body.external_name || `${prov.toUpperCase()} Account`; row.last_sync_at = new Date().toISOString();
              return { data: { connected: true, provider: prov }, error: null };
            }
            row.status = "connected";
            row.last_sync_at = new Date().toISOString();
            const count = prov === "samsara" || prov === "motive" ? tableRows("assets").filter((a) => a.kind === "truck").length : 3;
            const detail = prov === "quickbooks" || prov === "xero"
              ? `Demo synced ${count} invoice(s) cleanly`
              : prov === "samsara" || prov === "motive"
                ? `Demo pulled GPS & odometer for ${count} trucks`
                : `Demo synced ${count} fuel/mail records`;
            insertRow("integration_sync_logs", { org_id: orgId, provider: prov, direction: "pull", entity_type: "demo_sync", records_synced: count, status: "ok", detail });
            return { data: { ok: true, provider: prov, records_synced: count, detail }, error: null };
          }
          if (name === "stripe-billing") {
            const orgId = body.org_id || ORG;
            let sub = tableRows("subscriptions").find((s) => s.org_id === orgId);
            if (!sub) sub = insertRow("subscriptions", { org_id: orgId, plan: "trial", status: "trialing" });
            const plan = body.plan === "solo" ? "solo" : "fleet";
            const trucks = tableRows("assets").filter((a) => a.org_id === orgId && a.kind === "truck" && !a.archived_at).length;
            sub.plan = plan; sub.status = "active"; sub.billable_trucks = trucks; sub.truck_limit = plan === "solo" ? 1 : 50;
            return { data: { updated: true, demo: true, plan, status: "active" }, error: null };
          }
          if (name === "route-geometry") {
            if (body.action === "autocomplete") {
              const q = String(body.query || "").toLowerCase();
              const saved = runRpc("search_locations_autocomplete", { p_org: body.org_id || ORG, p_q: q, p_limit: 5 }) as R[];
              const geo = GEO_HUBS.filter(([c, st]) => `${c} ${st}`.toLowerCase().includes(q)).slice(0, 6).map(([city, state, lat, lng, zip]) => ({
                source: "geo", name: `${city} Freight Hub`, address: { line1: "", city, state, zip }, lat, lng, label: `${city}, ${state} ${zip}`,
              }));
              return { data: { suggestions: [...saved.map((s) => ({ source: "saved", ...s })), ...geo] }, error: null };
            }
            return { data: demoRouteGeometry(body.waypoints || []), error: null };
          }
          return { data: null, error: { message: `Unknown function: ${name}` } };
        } catch (e) {
          return { data: null, error: { message: (e as Error).message } };
        }
      },
    },
  };
}

export { ARTICLES };
