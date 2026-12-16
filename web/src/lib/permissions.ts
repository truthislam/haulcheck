export type PermKey =
  | "view_loads"
  | "edit_loads"
  | "dispatch"
  | "view_customers"
  | "view_carriers"
  | "view_fleet"
  | "view_drivers"
  | "manage_compliance"
  | "manage_messages"
  | "manage_tracking"
  | "view_reports"
  | "view_own_commission"
  | "view_money"
  | "manage_billing"
  | "manage_settlements"
  | "manage_expenses"
  | "manage_team"
  | "manage_settings"
  | "manage_plan_billing";

export type PermMap = Record<PermKey, boolean>;

export const ROLE_DESCRIPTIONS: Record<string, { title: string; summary: string }> = {
  owner: {
    title: "Owner",
    summary: "Full access across dispatch, drivers, invoicing, settlements, reports, team roles, and billing.",
  },
  admin: {
    title: "Admin",
    summary: "Runs day-to-day operations, finance, and team permissions. Cannot change the SaaS subscription plan by default.",
  },
  dispatcher: {
    title: "Dispatcher",
    summary: "Books freight, assigns drivers or partner carriers, sends check calls and alerts, and sees only their own commission — no company revenue, margins, invoices, or driver pay.",
  },
  accountant: {
    title: "Accountant",
    summary: "Sees invoices, factoring, settlements, expenses, fuel/IFTA, and profitability reports, but cannot dispatch loads.",
  },
  maintenance: {
    title: "Maintenance",
    summary: "Manages equipment, PM schedules, shop work orders, and repairs without dispatch or payroll access.",
  },
  driver: {
    title: "Driver",
    summary: "Sees only their own assigned trips, stop actions, document uploads, messages, and approved pay statements.",
  },
};

export const PERM_GROUPS: { group: string; items: { key: PermKey; label: string; help: string }[] }[] = [
  {
    group: "Dispatch & Fleet Operations",
    items: [
      { key: "view_loads", label: "View loads & stops", help: "Open the loads list, stops, paperwork status, and tracking links." },
      { key: "edit_loads", label: "Create & edit loads", help: "Create loads, upload rate cons, update appointments and stops." },
      { key: "dispatch", label: "Dispatch & block drivers", help: "Assign drivers, owner-operators, trucks, or partner carriers, and block/unblock drivers from dispatch." },
      { key: "view_drivers", label: "View driver roster", help: "Open driver profiles, terminals, CDL/medical dates, and documents." },
      { key: "view_fleet", label: "View trucks & trailers", help: "See equipment, out-of-service toggles, and maintenance history." },
      { key: "view_customers", label: "View brokers & shippers", help: "Open customer contacts and FMCSA authority verification." },
      { key: "view_carriers", label: "View partner carriers", help: "See external carriers, COI expiry, and safety checks." },
      { key: "manage_tracking", label: "Live map & tracking links", help: "See truck locations and share branded broker tracking links." },
      { key: "manage_messages", label: "Driver chat & alerts", help: "Message drivers and send alert broadcasts requiring acknowledgement." },
      { key: "manage_compliance", label: "Safety & compliance", help: "Update driver compliance docs, truck maintenance, and PM schedules." },
    ],
  },
  {
    group: "Financials & Payroll (Hidden from dispatchers by default)",
    items: [
      { key: "view_money", label: "View rates, revenue & margins", help: "See load dollar amounts, profit margins, invoices, expenses, and financial search results." },
      { key: "manage_billing", label: "Invoices & factoring", help: "Create invoices, send factoring packets, and record customer payments." },
      { key: "manage_settlements", label: "Driver & staff settlements", help: "Build, approve, pay, and void driver/dispatcher pay statements." },
      { key: "manage_expenses", label: "Expenses & fuel/IFTA", help: "Log expenses, recurring bills, fuel purchases, and quarterly IFTA." },
      { key: "view_own_commission", label: "View own commission", help: "See their own commission statement and pending per-load commission." },
      { key: "view_reports", label: "Operational reports & scorecards", help: "Open Reports tab (financial columns still require View rates/revenue)." },
    ],
  },
  {
    group: "Company & Team Admin",
    items: [
      { key: "manage_team", label: "Team & role permissions", help: "Invite office staff and customize individual permissions." },
      { key: "manage_settings", label: "Company settings & branding", help: "Edit company details, logo, colors, factoring rate, and integrations." },
      { key: "manage_plan_billing", label: "Subscription & plan billing", help: "Change Haulcheck subscription tier and payment card." },
    ],
  },
];

export const DEFAULT_ROLE_PERMS: Record<string, PermMap> = {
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
  driver: {
    view_loads: false, edit_loads: false, dispatch: false, view_customers: false, view_carriers: false,
    view_fleet: false, view_drivers: false, manage_compliance: false, manage_messages: false,
    manage_tracking: false, view_reports: false, view_own_commission: false, view_money: false,
    manage_billing: false, manage_settlements: false, manage_expenses: false, manage_team: false,
    manage_settings: false, manage_plan_billing: false,
  },
};

export function resolvePerms(role: string, overrides?: Record<string, boolean> | null): PermMap {
  if (role === "owner") return { ...DEFAULT_ROLE_PERMS.owner };
  const base = DEFAULT_ROLE_PERMS[role] ?? DEFAULT_ROLE_PERMS.driver;
  const out = { ...base };
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (k in out && typeof v === "boolean") out[k as PermKey] = v;
    }
  }
  return out;
}
