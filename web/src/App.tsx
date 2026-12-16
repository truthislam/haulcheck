import { Component, useCallback, useEffect, useRef, useState } from "react";
import { openCompany } from "./lib/company";
import type { ErrorInfo, ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { isDemo, sb } from "./supabase";
import { switchDemoRole, type DemoRole } from "./demo/client";
import { resolvePerms } from "./lib/permissions";
import Mark from "./Mark";
import SignIn from "./pages/SignIn";
import Onboarding from "./pages/Onboarding";
import Money from "./pages/Money";
import Import from "./pages/Import";
import Queue from "./pages/Queue";
import StatementReview from "./pages/StatementReview";
import RateConReview from "./ratecon/RateConReview";
import Loads from "./pages/Loads";
import LoadDetail from "./pages/LoadDetail";
import { RecordList, RecordEdit, KINDS } from "./pages/Records";
import Dispatch from "./pages/Dispatch";
import Invoices, { InvoiceDetail } from "./pages/Invoices";
import Settlements, { SettlementDetail } from "./pages/Settlements";
import Expenses from "./pages/Expenses";
import Fuel from "./pages/Fuel";
import Compliance from "./pages/Compliance";
import Reports from "./pages/Reports";
import Team from "./pages/Team";
import Settings from "./pages/Settings";
import Join from "./pages/Join";
import Driver from "./pages/Driver";
import Tracking from "./pages/Tracking";
import Messages from "./pages/Messages";
import Track from "./pages/Track";
import Portal from "./pages/Portal";
import Ops from "./pages/Ops";
import Today from "./pages/Today";
import Brokerage from "./pages/Brokerage";
import OnboardOO from "./pages/OnboardOO";
import MyCommission from "./pages/Commission";
import LoadBoard from "./pages/LoadBoard";
import DocReview from "./pages/DocReview";
import Setup, { setupState, nextStep, STEPS } from "./pages/Setup";
import { useManagerVoice } from "./lib/managerVoice";
import AskHaulcheck from "./AskHaulcheck";
import Palette from "./Palette";
import Help from "./pages/Help";
import {
  IconCheck,
  IconChevronsLeft,
  IconCompliance,
  IconContacts,
  IconDashboard,
  IconDispatch,
  IconExpenses,
  IconFleet,
  IconFuel,
  IconHelp,
  IconImport,
  IconInbox,
  IconArrowRight,
  IconInvoices,
  IconLoads,
  IconLogout,
  IconMenu,
  IconMessages,
  IconMic,
  IconMoney,
  IconReports,
  IconSearch,
  IconSettings,
  IconSettlements,
  IconSparkles,
  IconTeam,
  IconTracking,
  IconX,
  initialsOf,
} from "./components/Icons";

type ErrProps = { resetKey: string; fallbackAction?: { label: string; onClick: () => void }; children: ReactNode };
class ErrorBoundary extends Component<ErrProps, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidUpdate(prev: ErrProps) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Screen render error:", error, info.componentStack);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="card" role="alert" style={{ margin: "var(--space-md) auto", maxWidth: 560 }}>
        <h2>Something went wrong on this screen</h2>
        <p className="muted small">{this.state.error.message || "Unexpected display error."}</p>
        <div className="acts">
          <button type="button" className="btn pri" onClick={() => this.setState({ error: null })}>Try again</button>
          {this.props.fallbackAction && (
            <button type="button" className="btn" onClick={() => { this.props.fallbackAction!.onClick(); this.setState({ error: null }); }}>
              {this.props.fallbackAction.label}
            </button>
          )}
        </div>
      </div>
    );
  }
}

type Member = {
  org_id: string;
  role: string;
  permission_overrides?: Record<string, boolean> | null;
  organizations: { name: string; settings?: { voice?: { enabled?: boolean }; arrival?: { mode?: string } } | null } | null;
};
type Route = { page: string; q: URLSearchParams };

const ALIAS: Record<string, [string, string?]> = { "": ["today"], dash: ["today"], home: ["today"], tax: ["money"], board: ["dispatch"], pay: ["settlements"], inv: ["invoices"], ifta: ["fuel", "tab=ifta"], broker: ["brokerage"] };
const VALID_PAGES = ["today", "ops", "money", "commission", "loadboard", "inbox", "import", "review", "loads", "load", "dispatch", "brokerage", "onboard-oo", "invoices", "invoice", "settlements", "settlement", "expenses", "fuel", "compliance", "setup", "drivers", "fleet", "customers", "carriers", "locations", "reports", "rec", "team", "settings", "join", "tracking", "messages", "track", "portal", "help"];

function readRoute(): Route {
  const portalMatch = location.pathname.match(/^\/portal\/([^/?#]+)/);
  if (portalMatch) {
    const q = new URLSearchParams(location.search);
    q.set("t", portalMatch[1]);
    return { page: "portal", q };
  }
  const trackMatch = location.pathname.match(/^\/track\/([^/?#]+)/);
  if (trackMatch) {
    const q = new URLSearchParams(location.search);
    q.set("t", trackMatch[1]);
    return { page: "track", q };
  }
  const [raw, query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const alias = ALIAS[raw];
  const path = alias ? alias[0] : raw;
  const qStr = alias?.[1] && !query ? alias[1] : query;
  return { page: VALID_PAGES.includes(path) ? path : "today", q: new URLSearchParams(qStr) };
}

// Keep raw SVG path fragments for Palette backward compatibility
const ICONS: Record<string, ReactNode> = {
  today: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  ops: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  money: <><path d="M4 7h16v10H4z" /><circle cx="12" cy="12" r="2.5" /></>,
  inbox: <><path d="M4 13 6.5 5h11L20 13v6H4z" /><path d="M4 13h5l1 2h4l1-2h5" /></>,
  import: <path d="M12 4v10M8 10l4 4 4-4M5 19h14" />,
  loads: <><path d="M3 6h11v10H3z" /><path d="M14 9h4l3 3v4h-7" /><circle cx="7" cy="17.5" r="1.5" /><circle cx="17" cy="17.5" r="1.5" /></>,
  invoices: <><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z" /><path d="M9 8h6M9 12h6M9 16h3" /></>,
  settlements: <><path d="M4 6h16v12H4z" /><path d="M8 10h8M8 14h5" /></>,
  expenses: <><path d="M5 4h14v16H5z" /><path d="M9 8h6M9 12h6M9 16h4" /></>,
  fuel: <><path d="M5 20V5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v15M4 20h11M5 10h9" /><path d="M14 8h2l2 2v7a1.5 1.5 0 0 0 3 0V9l-3-3" /></>,
  tracking: <><path d="M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12z" /><path d="M9 9l2 2 4-4" /></>,
  messages: <path d="M4 5h16v11H9l-5 4z" />,
  dispatch: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M9 4v16" /><path d="M12 14h5" /></>,
  brokerage: <><path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5" /></>,
  carriers: <><path d="M1 3h15v13H1z" /><path d="M16 8h4l3 3v5h-7z" /><circle cx="5.5" cy="18.5" r="2.5" /><circle cx="18.5" cy="18.5" r="2.5" /></>,
  drivers: <><circle cx="12" cy="8" r="3.5" /><path d="M5 20c1-4 4-6 7-6s6 2 7 6" /></>,
  fleet: <><path d="M3 15h18M5 15V9h9v6M14 11h4l2 4" /><circle cx="7" cy="17.5" r="1.5" /><circle cx="17" cy="17.5" r="1.5" /></>,
  customers: <><path d="M4 20V6l8-3 8 3v14" /><path d="M9 20v-5h6v5M8 9h2M14 9h2" /></>,
  reports: <><path d="M4 20V10M10 20V4M16 20v-7M2 20h20" /></>,
  locations: <><path d="M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12z" /><circle cx="12" cy="9" r="2.5" /></>,
  team: <><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c.5-3.5 3.2-6 6.5-6s6 2.5 6.5 6" /><circle cx="17" cy="9" r="2.5" /><path d="M17 14c2.5 0 4.2 2 4.5 5" /></>,
  help: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14" /><path d="M12 17.5h0" /></>,
  commission: <><path d="M12 3v18M16 7.5c0-1.5-1.8-2.5-4-2.5s-4 1-4 2.5 1.5 2 4 2.5 4 1 4 2.5-1.8 2.5-4 2.5-4-1-4-2.5" /></>,
  loadboard: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  settings: <><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></>,
};

// CLICK-MAP §B: five hubs. Each hub has a sub-tab bar; the sidebar shows hubs only.
type Hub = { id: "today" | "loads" | "people" | "money"; label: string; icon: ReactNode; tabs: [string, string][] };

const HUBS: Hub[] = [
  { id: "today", label: "Today", icon: <IconDashboard size={18} />, tabs: [["today", "Today"], ["ops", "Fleet overview"]] },
  { id: "loads", label: "Loads", icon: <IconLoads size={18} />, tabs: [["loads", "Loads"], ["dispatch", "Dispatch"], ["tracking", "Live map"], ["loadboard", "Find loads"], ["brokerage", "Brokerage"]] },
  { id: "people", label: "People & Equipment", icon: <IconTeam size={18} />, tabs: [["drivers", "Drivers"], ["fleet", "Trucks & trailers"], ["compliance", "Compliance"], ["carriers", "Partner carriers"], ["customers", "Customers"], ["locations", "Locations"], ["team", "Team"]] },
  { id: "money", label: "Money", icon: <IconMoney size={18} />, tabs: [["commission", "My commission"], ["invoices", "Invoices"], ["settlements", "Driver pay"], ["expenses", "Expenses"], ["fuel", "Fuel & IFTA"], ["money", "Books"], ["reports", "Reports"], ["inbox", "Inbox"], ["import", "Add files"]] },
];

// Which sub-tab a page lights up (detail pages map to their list).
function tabOf(page: string, q: URLSearchParams): string {
  if (page === "review") return "inbox";
  if (page === "load") return "loads";
  if (page === "invoice") return "invoices";
  if (page === "settlement") return "settlements";
  if (page === "onboard-oo") return "drivers";
  if (page === "setup") return "today";
  if (page === "rec") return KINDS[q.get("kind") ?? "driver"]?.list ?? "drivers";
  return page;
}

type SetupPill = { done: number; total: number; next: string; href: string };

export default function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [member, setMember] = useState<Member | null | undefined>(undefined);
  const [companies, setCompanies] = useState<{ org_id: string; name: string }[]>([]);
  const [route, setRoute] = useState<Route>(readRoute);
  const [toast, setToast] = useState("");
  const [todo, setTodo] = useState(0);
  const [err, setErr] = useState("");
  const [setup, setSetup] = useState<SetupPill | null>(null);
  const [ask, setAsk] = useState(false);
  const [askPrompt, setAskPrompt] = useState<string | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const [pal, setPal] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem("hc_sb_collapsed") === "1"; } catch { return false; }
  });
  const timer = useRef<number | undefined>(undefined);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem("hc_sb_collapsed", next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  };

  const openCopilot = useCallback((prompt?: string) => {
    setAskPrompt(prompt);
    setAsk(true);
  }, []);

  const say = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(""), 4000);
  }, []);

  useEffect(() => {
    sb.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = sb.auth.onAuthStateChange((_e, s) => setSession(s));
    const onHash = () => { setRoute(readRoute()); setMobileOpen(false); window.scrollTo(0, 0); };
    window.addEventListener("hashchange", onHash);
    return () => { data.subscription.unsubscribe(); window.removeEventListener("hashchange", onHash); };
  }, []);

  const uid = session?.user.id;
  const loadMember = useCallback(async () => {
    if (!uid) { setMember(undefined); return; }
    const { data, error } = await sb.from("members").select("org_id, role, permission_overrides, organizations(name, settings)")
      .eq("user_id", uid).is("archived_at", null);
    if (error) { setErr(error.message); return; }
    const all = (data as unknown as Member[] | null) ?? [];
    let want: string | null = null;
    try { want = localStorage.getItem("hc_org"); } catch { /* storage blocked */ }
    setCompanies(all.map((m) => ({ org_id: m.org_id, name: m.organizations?.name ?? "Company" })));
    setMember(all.find((m) => m.org_id === want) ?? all[0] ?? null);
  }, [uid]);
  const switchOrg = openCompany;
  useEffect(() => { loadMember(); }, [loadMember]);
  useEffect(() => {
    const h = () => { loadMember(); };
    window.addEventListener("hc-org", h);
    return () => window.removeEventListener("hc-org", h);
  }, [loadMember]);

  const org = member?.org_id;
  const voice = useManagerVoice({ org: org ?? "", say, openCopilot });
  const voiceOn = member?.organizations?.settings?.voice?.enabled !== false; // owners turn this off in Settings
  const am = member?.organizations?.settings?.arrival?.mode;
  const arrivalMode: "tap" | "ask" | "auto" = am === "tap" || am === "auto" ? am : "ask";
  useEffect(() => {
    if (!org) return;
    let live = true;
    const count = async () => {
      const res = await sb.from("document_extractions").select("id", { count: "exact", head: true })
        .eq("org_id", org).in("status", ["needs_review", "failed"]);
      if (live) setTodo(res.count ?? 0);
      const h = await setupState(org);
      if (!live || !h) return;
      const n = nextStep(h);
      const done = 1 + (h.truck ? 1 : 0) + (h.driver ? 1 : 0) + (h.load ? 1 : 0);
      setSetup(n ? { done, total: 4, next: "Add your " + (STEPS.find(([k]) => k === n)?.[1] ?? n).toLowerCase(), href: "#/setup?step=" + n } : null);
    };
    count();
    const t = setInterval(count, 30000);
    return () => { live = false; clearInterval(t); };
  }, [org, route.page, tick]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPal(true); }
      else if (e.key === "Escape") { setPal(false); setAsk(false); setMobileOpen(false); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const urlToken = route.page === "join" ? route.q.get("token") : null;
  if (urlToken) { try { sessionStorage.setItem("hc_join", urlToken); } catch { /* private window */ } }
  let joinToken = urlToken;
  if (!joinToken) { try { joinToken = sessionStorage.getItem("hc_join"); } catch { joinToken = null; } }

  if (route.page === "track") return <Track token={route.q.get("t")} />;
  if (route.page === "portal") return <Portal token={route.q.get("t")} autoOptOut={route.q.get("optout") === "1"} />;
  if (session === undefined) return <p className="muted" style={{ padding: "var(--space-lg)" }}>Loading</p>;
  if (!session) return <SignIn />;
  if (member === undefined) return <p className="muted" style={{ padding: "var(--space-lg)" }}>{err ? <span className="err">Your account could not be loaded. {err}</span> : "Loading"}</p>;
  if (joinToken) {
    const clear = () => { try { sessionStorage.removeItem("hc_join"); } catch { /* ignore */ } };
    return <Join token={joinToken} hasCompany={!!member}
      onJoined={async () => { clear(); await loadMember(); location.hash = "#/money"; }}
      onSkip={() => { clear(); location.hash = "#/money"; setRoute(readRoute()); }} />;
  }
  if (!member || !org) return <Onboarding onCreated={loadMember} />;

  if (member.role === "driver") {
    return (
      <div className="dv-shell">
        <header className="dv-head">
          <Mark href="#/" />
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            {isDemo && <a className="link" href="../">Website</a>}
            <button type="button" className="link" onClick={() => sb.auth.signOut()}>Sign out</button>
          </div>
          {isDemo && (
            <div className="role-switcher" role="group" aria-label="Switch live role view" style={{ display: "inline-flex", background: "rgba(255,255,255,0.08)", padding: 3, borderRadius: 8, gap: 4 }}>
              <button
                type="button"
                className="btn small"
                style={{ minHeight: 28, padding: "2px 10px", background: "transparent", color: "#fff", border: "1px solid rgba(255,255,255,0.22)" }}
                onClick={() => { switchDemoRole("owner"); if (!location.hash || location.hash === "#/") location.hash = "#/today"; }}
              >
                Fleet Manager View
              </button>
              <button
                type="button"
                className="btn small"
                style={{ minHeight: 28, padding: "2px 10px", background: "transparent", color: "#fff", border: "1px solid rgba(255,255,255,0.22)" }}
                onClick={() => { switchDemoRole("dispatcher"); if (!location.hash || location.hash === "#/") location.hash = "#/today"; }}
              >
                Dispatcher
              </button>
              <span
                style={{ display: "inline-flex", alignItems: "center", padding: "2px 10px", borderRadius: 6, background: "#FFC857", color: "#061629", fontWeight: 700, fontSize: "0.78rem" }}
                aria-current="true"
              >
                Driver Cab View
              </span>
            </div>
          )}
        </header>
        <main>
          <ErrorBoundary
            resetKey={`driver:${route.page}`}
            fallbackAction={isDemo ? { label: "Back to Manager view", onClick: () => { switchDemoRole("owner"); location.hash = "#/today"; } } : undefined}
          >
            <Driver org={org} say={say} voiceOn={voiceOn} arrivalMode={arrivalMode} />
          </ErrorBoundary>
        </main>
        {toast && <div className="toast" role="status" aria-live="polite"><span>{toast}</span></div>}
      </div>
    );
  }

  const perms = resolvePerms(member.role, member.permission_overrides);
  const canMoney = perms.view_money;
  const canBill = perms.manage_billing;
  const canSettle = perms.manage_settlements;
  const canSpend = perms.manage_expenses;
  const canDispatch = perms.dispatch;
  const isAdmin = perms.manage_team || perms.manage_settings || perms.manage_plan_billing;
  const canMsg = perms.manage_messages;

  const canView = (k: string) => {
    if (k === "today" || k === "ops" || k === "help") return true;
    if (k === "commission") return perms.view_own_commission && !canMoney;
    if (k === "loads" || k === "loadboard") return perms.view_loads;
    if (k === "dispatch") return perms.dispatch;
    if (k === "brokerage") return perms.dispatch || perms.view_money;
    if (k === "tracking") return perms.manage_tracking;
    if (k === "messages") return perms.manage_messages;
    if (k === "carriers") return perms.view_carriers;
    if (k === "fleet") return perms.view_fleet;
    if (k === "drivers") return perms.view_drivers;
    if (k === "customers") return perms.view_customers;
    if (k === "locations") return perms.view_loads || perms.dispatch;
    if (k === "team") return perms.manage_team;
    if (k === "settings") return perms.manage_settings || perms.manage_team || perms.manage_plan_billing;
    if (k === "invoices") return canBill || canMoney;
    if (k === "settlements") return canSettle || canMoney;
    if (k === "expenses" || k === "fuel") return canSpend || canMoney;
    if (k === "money") return canMoney;
    if (k === "compliance") return perms.manage_compliance || perms.view_fleet || perms.view_drivers;
    if (k === "reports") return perms.view_reports;
    if (k === "inbox" || k === "import") return perms.edit_loads || perms.manage_expenses || perms.manage_compliance;
    return false;
  };

  const go = (hash: string) => { location.hash = hash; };
  const id = route.q.get("id");
  let page: ReactNode;
  // Setup shows as a banner on Today until it's done (CLICK-MAP §B).
  const todayPage = (
    <>
      {setup && isAdmin && (
        <a className="setup-banner" href={setup.href}>
          <strong>Finish setting up: {setup.done} of {setup.total} done.</strong>
          <span>{setup.next} →</span>
        </a>
      )}
      <Today org={org} role={member.role} canMoney={canMoney} onOpenCopilot={openCopilot} say={say} />
    </>
  );
  if (route.page === "setup" && isAdmin) page = <Setup org={org} step={route.q.get("step")} say={say} onChange={() => setTick((n) => n + 1)} />;
  else if (route.page === "inbox" && canView("inbox")) page = <Queue org={org} onCount={setTodo} />;
  else if (route.page === "import" && canView("import")) page = <Import org={org} say={say} />;
  else if (route.page === "loads" && canView("loads")) page = <Loads org={org} perms={perms} say={say} />;
  else if (route.page === "loadboard" && canView("loadboard")) page = <LoadBoard org={org} perms={perms} say={say} />;
  else if (route.page === "load" && canView("loads")) page = <LoadDetail key={id ?? "new"} org={org} id={id} perms={perms} say={say} />;
  else if (route.page === "dispatch" && canDispatch) page = <Dispatch org={org} canMoney={canMoney} say={say} />;
  else if (route.page === "brokerage" && canView("brokerage")) page = <Brokerage org={org} tab={route.q.get("tab")} canEdit={canBill} canMoney={canMoney} say={say} />;
  else if (route.page === "onboard-oo" && (canDispatch || isAdmin)) page = <OnboardOO org={org} isAdmin={isAdmin} say={say} />;
  else if (route.page === "tracking" && perms.manage_tracking) page = <Tracking org={org} canLink={perms.manage_tracking} say={say} />;
  else if (route.page === "messages" && canMsg) page = <Messages org={org} driver={route.q.get("d")} canAlert={perms.manage_messages} say={say} />;
  else if (route.page === "invoices" && canView("invoices")) page = <Invoices org={org} tab={route.q.get("tab")} canEdit={canBill} say={say} />;
  else if (route.page === "invoice" && id && canView("invoices")) page = <InvoiceDetail key={id} org={org} id={id} canEdit={canBill} say={say} />;
  else if (route.page === "settlements" && canView("settlements")) page = <Settlements org={org} tab={route.q.get("tab")} canEdit={canSettle} say={say} />;
  else if (route.page === "expenses" && canView("expenses")) page = <Expenses org={org} tab={route.q.get("tab")} canEdit={canSpend} say={say} />;
  else if (route.page === "fuel" && canView("fuel")) page = <Fuel org={org} tab={route.q.get("tab")} canEdit={canSpend} isAdmin={perms.manage_settings} say={say} />;
  else if (route.page === "compliance" && canView("compliance")) page = <Compliance org={org} tab={route.q.get("tab")} canEdit={perms.manage_compliance} say={say} />;
  else if (route.page === "settlement" && id && canView("settlements")) page = <SettlementDetail key={id} org={org} id={id} canEdit={canSettle} say={say} />;
  else if (["drivers", "fleet", "customers", "carriers", "locations"].includes(route.page) && canView(route.page)) page = <RecordList key={route.page} org={org} list={route.page} perms={perms} say={say} />;
  else if (route.page === "team" && canView("team")) page = <Team org={org} isOwner={member.role === "owner"} say={say} />;
  else if (route.page === "settings" && canView("settings")) page = <Settings org={org} tab={route.q.get("tab")} canPlanBilling={perms.manage_plan_billing} isOwner={member.role === "owner"} say={say} onSaved={loadMember} />;
  else if (route.page === "reports" && canView("reports")) page = <Reports org={org} tab={route.q.get("tab")} canMoney={canMoney} />;
  else if (route.page === "commission" && perms.view_own_commission) page = <MyCommission org={org} />;
  else if (route.page === "help") page = <Help open={route.q.get("a")} onAsk={() => setAsk(true)} />;
  else if (route.page === "rec") {
    const kd = route.q.get("kind") ?? "driver";
    const rList = KINDS[kd]?.list ?? "drivers";
    if (canView(rList)) page = <RecordEdit key={kd + (id ?? "new")} org={org} kind={kd} id={id} perms={perms} say={say} />;
    else page = todayPage;
  } else if (route.page === "review" && id && route.q.get("kind") === "relay_statement" && canView("inbox"))
    page = <StatementReview key={id} id={id} say={say} onDone={(w) => go(w ? "#/money?w=" + w : "#/inbox")} />;
  else if (route.page === "review" && id && ["fuel_receipt", "fuel_statement", "expense_receipt", "shop_invoice", "compliance_doc", "factoring_remittance"].includes(route.q.get("kind") ?? "") && canView("inbox"))
    page = <DocReview key={id} org={org} id={id} say={say} onDone={(dest) => go(dest || "#/inbox")} />;
  else if (route.page === "review" && id && canView("inbox"))
    page = (
      <>
        <div className="head"><div><h1>Check the rate confirmation</h1><p className="muted">Fix anything that was read wrong, then make the load.</p></div><a className="btn" href="#/inbox">Back to the inbox</a></div>
        <RateConReview key={id} supabase={sb} extractionId={id}
          onDone={(loadId) => { say(loadId ? "Load made from the rate confirmation." : "Rate confirmation thrown out."); go("#/inbox"); }} />
      </>
    );
  else if (route.page === "money" && canMoney)
    page = <Money org={org} week={route.q.get("w")} canSetTax={perms.manage_settings} say={say} />;
  else if (route.page === "ops") page = <Ops org={org} role={member.role} canMoney={canMoney} onOpenCopilot={openCopilot} />;
  else page = todayPage;

  const current = tabOf(route.page, route.q);

  const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);

  // Hubs filtered by permission; a hub with no visible tabs disappears.
  const ownCommissionOnly = !canMoney && perms.view_own_commission;
  const visibleHubs = HUBS
    .map((h) => ({
      ...h,
      label: h.id === "money" && ownCommissionOnly ? "My Commission" : h.label,
      tabs: h.tabs.filter(([k]) => canView(k)),
    }))
    .filter((h) => h.tabs.length > 0);
  const activeHub = visibleHubs.find((h) => h.tabs.some(([k]) => k === current)) ?? null;
  const flatTabs: [string, string][] = visibleHubs.flatMap((h) => h.tabs);
  const who = member.organizations?.name ?? "Your company";
  const initials = initialsOf(who);
  const isFlush = route.page === "tracking";

  return (
    <div className={`app-shell${collapsed ? " is-collapsed" : ""}${mobileOpen ? " is-mobile-open" : ""}`}>
      {mobileOpen && <div className="sb-backdrop" aria-hidden="true" onClick={() => setMobileOpen(false)} />}

      <aside className="sidebar" aria-label="Primary navigation">
        <div className="sb-brand">
          <a className="sb-logo" href="#/today" aria-label="Haulcheck, go to Today">
            <span className="mark-box" aria-hidden="true"><IconCheck size={16} /></span>
            <span className="sb-logo-text">Haulcheck</span>
          </a>
          <button
            type="button"
            className="sb-collapse-btn"
            onClick={toggleCollapsed}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <IconChevronsLeft size={15} />
          </button>
          {mobileOpen && (
            <button
              type="button"
              className="sb-icon-btn"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation"
            >
              <IconX size={16} />
            </button>
          )}
        </div>

        <nav className="sb-nav">
          {visibleHubs.map((h) => (
            <a
              key={h.id}
              href={`#/${h.tabs[0][0]}`}
              className="sb-link sb-hub"
              aria-current={activeHub?.id === h.id ? "page" : undefined}
              title={h.label}
            >
              {h.icon}
              <span className="sb-link-text">{h.label}</span>
              {h.id === "money" && todo > 0 && h.tabs.some(([k]) => k === "inbox") && (
                <span className="sb-badge" aria-label={`${todo} files awaiting review`}>{todo}</span>
              )}
            </a>
          ))}
          <button type="button" className="sb-link sb-hub sb-ask" onClick={() => openCopilot()} title="Ask Haulcheck">
            <IconSparkles size={18} />
            <span className="sb-link-text">Ask</span>
          </button>
        </nav>

        <div className="sb-foot">
          <div className="sb-user" title={`${who} (${session.user.email})`}>
            <span className="sb-avatar" aria-hidden="true">{initials}</span>
            <div className="sb-user-meta">
              {companies.length > 1 ? (
                <select className="sb-org sb-org-switch" value={member.org_id} aria-label="Switch company"
                  onChange={(e) => switchOrg(e.target.value)}>
                  {companies.map((c) => <option key={c.org_id} value={c.org_id}>{c.name}</option>)}
                </select>
              ) : <span className="sb-org">{who}</span>}
              <span className="sb-role">{member.role}</span>
            </div>
          </div>
          <div className="sb-foot-acts">
            <a className="sb-icon-btn" href="#/help" title="Help Center" aria-label="Help Center">
              <IconHelp size={15} />
              <span className="sb-foot-lbl">Help</span>
            </a>
            {isAdmin && (
              <a className="sb-icon-btn" href="#/settings" title="Company settings" aria-label="Settings">
                <IconSettings size={15} />
              </a>
            )}
            <button type="button" className="sb-icon-btn" onClick={() => sb.auth.signOut()} title="Sign out" aria-label="Sign out">
              <IconLogout size={15} />
            </button>
          </div>
        </div>
      </aside>

      <div className="frame">
        <header className="topbar">
          <div className="tb-left">
            <button
              type="button"
              className="sb-mobile-menu"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation menu"
              aria-expanded={mobileOpen}
            >
              <IconMenu size={18} />
            </button>
            <button type="button" className="search" onClick={() => setPal(true)} aria-keyshortcuts="Control+K Meta+K">
              <IconSearch size={15} />
              <span className="search-placeholder">Search loads, drivers, trucks</span>
              <kbd>{isMac ? "⌘K" : "Ctrl K"}</kbd>
            </button>
          </div>

          <div className="tb-right">
            {isDemo && (
              <div className="role-switcher" role="group" aria-label="Switch live role view" style={{ display: "inline-flex", alignItems: "center", background: "var(--color-bg, #F2F5F9)", border: "1px solid var(--color-rule, #DCE3EE)", padding: 3, borderRadius: 8, gap: 3 }}>
                <button
                  type="button"
                  onClick={() => switchDemoRole("owner")}
                  aria-pressed={member.role === "owner"}
                  style={{
                    border: 0, borderRadius: 6, padding: "4px 10px", fontSize: "0.78rem", fontWeight: 700, cursor: "pointer",
                    background: member.role === "owner" ? "#0A2342" : "transparent",
                    color: member.role === "owner" ? "#FFC857" : "#0A2342",
                  }}
                >
                  Fleet Manager
                </button>
                <button
                  type="button"
                  onClick={() => switchDemoRole("dispatcher")}
                  aria-pressed={member.role === "dispatcher"}
                  style={{
                    border: 0, borderRadius: 6, padding: "4px 10px", fontSize: "0.78rem", fontWeight: 700, cursor: "pointer",
                    background: member.role === "dispatcher" ? "#0A2342" : "transparent",
                    color: member.role === "dispatcher" ? "#FFC857" : "#0A2342",
                  }}
                >
                  Dispatcher
                </button>
                <button
                  type="button"
                  onClick={() => switchDemoRole("driver")}
                  style={{
                    border: 0, borderRadius: 6, padding: "4px 10px", fontSize: "0.78rem", fontWeight: 700, cursor: "pointer",
                    background: "#FFC857", color: "#061629",
                  }}
                  title="Switch to Driver Cab View (Scale Binder, Fuel, Miles & Trip GPS)"
                >
                  Driver Cab View <IconArrowRight size={13} />
                </button>
              </div>
            )}
            {setup && (
              <a className="setup-pill" href={setup.href} title={setup.next} aria-label={`Setup: ${setup.done} of ${setup.total} done`}>
                <span>Setup</span>
                <span className="setup-pill-text">{setup.done} of {setup.total}</span>
              </a>
            )}
            <a className="tb-icon-link" href="#/inbox" aria-label={`Document inbox (${todo} pending)`} title="Document Inbox">
              <IconInbox size={17} />
              {todo > 0 && <span className="tb-count">{todo}</span>}
            </a>
            {canMsg && (
              <a className="tb-icon-link" href="#/messages" aria-label="Messages" title="Driver Messages">
                <IconMessages size={17} />
              </a>
            )}
            <a className="tb-icon-link" href="#/help" aria-label="Help Center" title="Help Center">
              <IconHelp size={17} />
            </a>
            <button type="button" className="copilot-btn" onClick={() => openCopilot()} aria-label="Open Haulcheck Co-Pilot">
              <IconSparkles size={15} />
              <span>Co-Pilot</span>
            </button>
          </div>
        </header>

        {activeHub && activeHub.tabs.length > 1 && (
          <nav className="subtabs" aria-label={`${activeHub.label} sections`}>
            {activeHub.tabs.map(([k, label]) => (
              <a key={k} href={`#/${k}`} className="subtab" aria-current={current === k ? "page" : undefined}>
                {label}
                {k === "inbox" && todo > 0 && <span className="subtab-count">{todo}</span>}
              </a>
            ))}
          </nav>
        )}

        {voiceOn && <button type="button" className={voice.listening ? "mic-fab is-listening" : "mic-fab"} onClick={voice.onMic} aria-pressed={voice.listening} aria-label={voice.listening ? "Listening. Tap when done" : "Talk to Haulcheck"} title="Talk to Haulcheck: what needs me, where's truck 12, assign load 1072 to Mike">
          <IconMic size={24} />
        </button>}

        <main className={isFlush ? "main main--flush" : "main"}>
          <ErrorBoundary
            resetKey={`${route.page}:${route.q.toString()}`}
            fallbackAction={{ label: "Go to Today", onClick: () => { location.hash = "#/today"; } }}
          >
            {page}
          </ErrorBoundary>
        </main>

        {!isFlush && (
          <footer className="main-foot">
            <span>{who}, signed in as {session.user.email}</span>
            <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
              {isDemo && (["owner", "dispatcher", "accountant", "driver"] as DemoRole[]).map((r) => (
                <button
                  key={r}
                  type="button"
                  className={member.role === r ? "link" : "link muted"}
                  style={{ fontWeight: member.role === r ? 700 : 400 }}
                  onClick={() => { switchDemoRole(r); if (r !== "driver" && location.hash === "") location.hash = "#/today"; }}
                >
                  {r.charAt(0).toUpperCase() + r.slice(1)} view
                </button>
              ))}
              {isDemo && <a className="link" href="../">Back to website</a>}
              <button type="button" className="link" onClick={() => sb.auth.signOut()}>Sign out</button>
            </div>
          </footer>
        )}
      </div>

      {pal && <Palette org={org} tabs={[...flatTabs, ["help", "Help"]]} icons={ICONS} onClose={() => setPal(false)} onAsk={(p) => { setPal(false); openCopilot(p); }} />}
      {ask && <AskHaulcheck org={org} page={route.page} entityId={id} initialPrompt={askPrompt} onClose={() => { setAsk(false); setAskPrompt(undefined); }} say={say} />}
      {toast && <div className="toast" role="status" aria-live="polite"><span>{toast}</span></div>}
    </div>
  );
}
