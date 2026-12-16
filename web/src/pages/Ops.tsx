import { useEffect, useMemo, useState } from "react";
import { isDemo, sb } from "../supabase";
import { addDays, fmtDate, fmtMoney, fmtShort, money, today, weekStart } from "../lib/format";
import { setupState } from "./Setup";
import LiveMap, { type MapPin } from "../lib/LiveMap";
import {
  DollarBreakdownDonut,
  HorizontalAgingBars,
  ProfitTrendChart,
  Sparkline,
  type AgingBucket,
  type DollarSlice,
  type ProfitWeek,
} from "../components/Charts";
import {
  IconAlert,
  IconArrowRight,
  IconClock,
  IconCompliance,
  IconDispatch,
  IconDollar,
  IconFileText,
  IconFleet,
  IconInbox,
  IconLoads,
  IconMoney,
  IconPlus,
  IconSparkles,
  IconTracking,
  IconUserPlus,
  StatusPill,
} from "../components/Icons";

type Props = {
  org: string;
  role: string;
  onOpenCopilot: (seedPrompt?: string) => void;
};

type ActionItem = { kind: string; severity: string; label: string; detail: string; route: string; due_on: string | null };

type Snapshot = {
  role: string;
  org: { name?: string; trucks?: number; drivers?: number; inbox_pending?: number };
  counts: { action_required: number; active_loads: number; overdue_invoices: number; ready_to_invoice: number; expiring_items: number };
  trailing_cpm_usd: number | null;
  action_required: ActionItem[];
  active_loads: { id: string; load_number: string; status: string; customer: string | null; loaded_miles: number | null; next_stop: string | null; drivers: string[] }[];
  overdue_invoices: { id: string; number: string; customer: string; due_on: string; days_overdue: number; balance_cents: number }[];
  ready_to_invoice: { id: string; load_number: string; customer: string; total_cents: number }[];
};

type MoneyCat = { direction: "in" | "out"; category: string; amount_cents: number };
type MoneySummary = {
  money_in_cents: number;
  money_out_cents: number;
  profit_cents: number;
  miles: number | null;
  loads: number;
  cost_per_mile_cents: number | null;
  income_per_mile_cents: number | null;
  by_category: MoneyCat[] | null;
  by_day: { day: string; in_cents: number; out_cents: number }[] | null;
};

type LedgerRow = { day: string; direction: "in" | "out"; amount_cents: number; load_id: string | null };
type AgingRow = { current_cents: number; d1_30_cents: number; d31_60_cents: number; d61_90_cents: number; d90_plus_cents: number; total_cents: number; open_invoices: number };

const QUICK_PROMPTS: { label: string; prompt: string }[] = [
  { label: "Morning briefing", prompt: "Morning briefing: what needs attention first today?" },
  { label: "Evaluate $2,450 load", prompt: "Evaluate $2,450 for 640 mi Chicago, IL to Atlanta, GA" },
  { label: "Available drivers", prompt: "Who is available right now with zero schedule conflicts?" },
  { label: "Ready to invoice", prompt: "Which delivered loads are waiting to be invoiced?" },
];

function greetingForHour(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

function pctDelta(cur: number, prev: number): number | null {
  if (!prev) return null;
  return Math.round(((cur - prev) / Math.abs(prev)) * 100);
}

function loadTone(status: string): "ok" | "warn" | "bad" | "info" | "neutral" {
  if (["in_transit", "accepted"].includes(status)) return "ok";
  if (["en_route_pickup", "at_pickup", "at_delivery", "assigned"].includes(status)) return "info";
  if (status === "booked") return "warn";
  return "neutral";
}

function buildDollarSlices(sum90: MoneySummary | null): DollarSlice[] {
  if (!sum90 || sum90.money_in_cents <= 0) return [];
  const rev = sum90.money_in_cents;
  const buckets = { driver: 0, carrier: 0, fuel: 0, repair: 0, fixed: 0, other: 0 };
  for (const c of sum90.by_category ?? []) {
    if (c.direction !== "out" || c.amount_cents <= 0) continue;
    if (["driver_pay", "dispatch_fee"].includes(c.category)) buckets.driver += c.amount_cents;
    else if (c.category === "carrier_pay") buckets.carrier += c.amount_cents;
    else if (["fuel", "def"].includes(c.category)) buckets.fuel += c.amount_cents;
    else if (["repairs", "tires", "maintenance_reserve", "scale"].includes(c.category)) buckets.repair += c.amount_cents;
    else if (["truck_payment", "truck_lease", "trailer_rental", "insurance", "occupational_acc", "eld", "ifta", "hvut", "plates", "permits"].includes(c.category)) buckets.fixed += c.amount_cents;
    else buckets.other += c.amount_cents;
  }
  const profit = Math.max(0, sum90.profit_cents);
  const raw: Omit<DollarSlice, "centsOfDollar">[] = [
    { key: "driver", label: "Driver pay", amountCents: buckets.driver, colorVar: "var(--chart-driver)" },
    { key: "carrier", label: "Carrier pay", amountCents: buckets.carrier, colorVar: "var(--chart-margin)" },
    { key: "fuel", label: "Fuel & DEF", amountCents: buckets.fuel, colorVar: "var(--chart-fuel)" },
    { key: "repair", label: "Repairs & tires", amountCents: buckets.repair, colorVar: "var(--chart-repair)" },
    { key: "fixed", label: "Truck & insurance", amountCents: buckets.fixed, colorVar: "var(--chart-fixed)" },
    { key: "other", label: "Other costs", amountCents: buckets.other, colorVar: "var(--chart-other)" },
    { key: "profit", label: "Net profit", amountCents: profit, colorVar: "var(--chart-profit)" },
  ];
  return raw
    .filter((s) => s.amountCents > 0)
    .map((s) => ({ ...s, centsOfDollar: Math.round((s.amountCents / rev) * 100) }));
}

export default function Ops({
  org, role, canMoney: canMoneyProp, onOpenCopilot,
}: {
  org: string; role: string; canMoney?: boolean; onOpenCopilot: (prompt?: string) => void;
}) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [allActions, setAllActions] = useState<ActionItem[]>([]);
  const [pins, setPins] = useState<MapPin[]>([]);
  const [prompt, setPrompt] = useState("");
  const [sum28, setSum28] = useState<MoneySummary | null>(null);
  const [sumPrev28, setSumPrev28] = useState<MoneySummary | null>(null);
  const [sum90, setSum90] = useState<MoneySummary | null>(null);
  const [ledger84, setLedger84] = useState<LedgerRow[]>([]);
  const [aging, setAging] = useState<AgingRow[]>([]);
  const [checkDone, setCheckDone] = useState<{ company: boolean; truck: boolean; driver: boolean; load: boolean; team: boolean; integration: boolean } | null>(null);
  const [hideChecklist, setHideChecklist] = useState<boolean>(() => {
    try { return localStorage.getItem("hc_hide_checklist") === "1"; } catch { return false; }
  });
  const canMoney = canMoneyProp ?? ["owner", "admin", "accountant"].includes(role);

  useEffect(() => {
    let live = true;
    const nowStr = today();
    const d27Ago = addDays(nowStr, -27);
    const d55Ago = addDays(nowStr, -55);
    const d28Ago = addDays(nowStr, -28);
    const d89Ago = addDays(nowStr, -89);
    const d83Ago = addDays(nowStr, -83);

    const coreCalls = Promise.all([
      sb.rpc("copilot_org_snapshot", { p_org: org, p_route: "#/ops", p_entity_id: null }),
      sb.rpc("action_required", { p_org: org }),
      sb.rpc("fleet_positions", { p_org: org }),
    ]);

    const finCalls = canMoney
      ? Promise.all([
          sb.rpc("money_summary", { p_org: org, p_from: d27Ago, p_to: nowStr }),
          sb.rpc("money_summary", { p_org: org, p_from: d55Ago, p_to: d28Ago }),
          sb.rpc("money_summary", { p_org: org, p_from: d89Ago, p_to: nowStr }),
          sb.from("money_ledger").select("day, direction, amount_cents, load_id").eq("org_id", org).gte("day", d83Ago).lte("day", nowStr),
          sb.rpc("ar_aging", { p_org: org }),
        ])
      : Promise.resolve(null);

    Promise.all([coreCalls, finCalls]).then(([ [s, ar, p], fin ]) => {
      if (!live) return;
      if (s.data) setSnap(s.data as Snapshot);
      if (Array.isArray(ar.data)) setAllActions(ar.data as ActionItem[]);
      if (Array.isArray(p.data)) {
        setPins(
          p.data
            .filter((x: any) => x.lat != null && x.lng != null)
            .map((x: any) => ({
              id: x.driver_id,
              lat: x.lat,
              lng: x.lng,
              unit: x.truck || String(x.driver_name || "DRV").split(" ")[0],
              label: x.truck ? `${x.driver_name} (Truck ${x.truck})` : x.driver_name,
              sub: x.load ? `${x.load.load_number} (${String(x.load.status).replace(/_/g, " ")})` : "Available",
              stale: x.stale,
              speed_mph: x.speed_mph,
              heading: x.heading,
            })),
        );
      }
      if (fin) {
        const [mCur, mPrev, m90, led, ag] = fin;
        if (mCur.data) setSum28(mCur.data as MoneySummary);
        if (mPrev.data) setSumPrev28(mPrev.data as MoneySummary);
        if (m90.data) setSum90(m90.data as MoneySummary);
        if (Array.isArray(led.data)) setLedger84(led.data as LedgerRow[]);
        if (Array.isArray(ag.data)) setAging(ag.data as AgingRow[]);
      }
    });
    if (!hideChecklist) {
      Promise.all([
        setupState(org),
        sb.from("members").select("id", { count: "exact", head: true }).eq("org_id", org).is("archived_at", null).neq("role", "driver"),
        sb.rpc("integration_status", { p_org: org }),
        sb.from("organizations").select("name,address").eq("id", org).maybeSingle(),
      ]).then(([st, memCount, intRes, orgRes]) => {
        if (!live || !st) return;
        const ints = Array.isArray(intRes.data) ? (intRes.data as { connected: boolean }[]).some((i) => i.connected) : false;
        const orgRow = orgRes.data as { name?: string | null; address?: unknown } | null;
        setCheckDone({
          company: Boolean(orgRow?.name && orgRow?.address),
          team: (memCount.count ?? 0) > 1,
          truck: st.truck > 0,
          driver: st.driver > 0,
          load: st.load > 0,
          integration: ints,
        });
      });
    }
    return () => { live = false; };
  }, [org, canMoney, hideChecklist]);

  const askNow = (text?: string) => {
    const q = (text ?? prompt).trim();
    setPrompt("");
    onOpenCopilot(q || undefined);
  };

  // Group 84 days into weekly trend buckets (showing active trailing weeks, minimum 6)
  const profitWeeks = useMemo<ProfitWeek[]>(() => {
    const curWs = weekStart(today());
    const byWs = new Map<string, { rev: number; cost: number }>();
    for (let w = 11; w >= 0; w--) {
      byWs.set(addDays(curWs, -w * 7), { rev: 0, cost: 0 });
    }
    for (const row of ledger84) {
      const ws = weekStart(row.day);
      const cur = byWs.get(ws);
      if (!cur) continue;
      if (row.direction === "in") cur.rev += Number(row.amount_cents ?? 0);
      else cur.cost += Number(row.amount_cents ?? 0);
    }
    const ordered = Array.from(byWs.entries()).sort(([a], [b]) => a.localeCompare(b));
    const firstNonZero = ordered.findIndex(([, v]) => v.rev > 0 || v.cost > 0);
    const sliceFrom = firstNonZero === -1 ? Math.max(0, ordered.length - 6) : Math.min(firstNonZero, Math.max(0, ordered.length - 6));
    return ordered.slice(sliceFrom).map(([ws, v]) => {
      const profit = v.rev - v.cost;
      const margin = v.rev > 0 ? (profit / v.rev) * 100 : null;
      return {
        key: ws,
        label: fmtShort(ws),
        revenueCents: v.rev,
        costCents: v.cost,
        profitCents: profit,
        marginPct: margin,
        partial: ws === curWs,
      };
    });
  }, [ledger84]);

  const sparkRev = useMemo(() => profitWeeks.map((w) => w.revenueCents), [profitWeeks]);
  const sparkProfit = useMemo(() => profitWeeks.map((w) => w.profitCents), [profitWeeks]);
  const sparkRpm = useMemo(
    () => (sum28?.by_day ?? []).map((d) => d.in_cents).filter((v) => v > 0),
    [sum28],
  );

  const agingTotals = useMemo(() => {
    const t = { current: 0, d1: 0, d31: 0, d61: 0, d90: 0, total: 0, overdue: 0 };
    for (const a of aging) {
      t.current += Number(a.current_cents ?? 0);
      t.d1 += Number(a.d1_30_cents ?? 0);
      t.d31 += Number(a.d31_60_cents ?? 0);
      t.d61 += Number(a.d61_90_cents ?? 0);
      t.d90 += Number(a.d90_plus_cents ?? 0);
      t.total += Number(a.total_cents ?? 0);
    }
    t.overdue = t.d1 + t.d31 + t.d61 + t.d90;
    return t;
  }, [aging]);

  const agingMiniBuckets: AgingBucket[] = [
    { key: "cur", label: "Current", amountCents: agingTotals.current, count: 0, colorVar: "var(--money-in)" },
    { key: "d1", label: "1 to 30 days", amountCents: agingTotals.d1, count: 0, colorVar: "var(--yellow)" },
    { key: "d31", label: "31 to 60 days", amountCents: agingTotals.d31, count: 0, colorVar: "var(--chart-fuel)" },
    { key: "d61", label: "61+ days", amountCents: agingTotals.d61 + agingTotals.d90, count: 0, colorVar: "var(--money-out)" },
  ];

  const dollarSlices = useMemo(() => buildDollarSlices(sum90), [sum90]);

  const actions = allActions.length ? allActions : (snap?.action_required ?? []);
  const lateCount = actions.filter((a) => a.kind === "late_stop").length;
  const expiringCount = actions.filter((a) => ["compliance", "maintenance", "carrier_compliance"].includes(a.kind)).length || (snap?.counts.expiring_items ?? 0);
  const unassignedCount = actions.filter((a) => a.kind === "no_driver").length;
  const overdueInvCount = snap?.counts.overdue_invoices ?? actions.filter((a) => a.kind === "overdue_invoice").length;
  const reviewCount = (snap?.org.inbox_pending ?? 0) + actions.filter((a) => a.kind === "missing_docs").length;

  const revDelta = sum28 && sumPrev28 ? pctDelta(sum28.money_in_cents, sumPrev28.money_in_cents) : null;
  const profDelta = sum28 && sumPrev28 ? pctDelta(sum28.profit_cents, sumPrev28.profit_cents) : null;
  const rpmCur = sum28?.income_per_mile_cents ?? null;
  const rpmPrev = sumPrev28?.income_per_mile_cents ?? null;
  const rpmDelta = rpmCur != null && rpmPrev != null ? pctDelta(rpmCur, rpmPrev) : null;
  const margin28 = sum28 && sum28.money_in_cents > 0 ? ((sum28.profit_cents / sum28.money_in_cents) * 100).toFixed(1) : null;

  const totalActions = snap?.counts.action_required ?? actions.length;

  return (
    <>
      <div className="head">
        <div>
          <h1>{greetingForHour()}, {snap?.org.name || "Fleet Command"}</h1>
          <p className="muted">
            {snap ? `${snap.org.trucks ?? 0} trucks, ${snap.org.drivers ?? 0} drivers` : "Loading live fleet overview"}
            {isDemo && " (Interactive Demo)"}
          </p>
        </div>
        <div className="acts">
          <a className="btn btn-primary" href="#/load"><IconPlus size={15} /> Create load</a>
          <a className="btn" href="#/brokerage"><IconLoads size={15} /> Brokerage</a>
          <a className="btn" href="#/onboard-oo"><IconUserPlus size={15} /> Sign on owner-op</a>
          <a className="btn" href="#/dispatch"><IconDispatch size={15} /> Dispatch</a>
        </div>
      </div>

      {/* 5-Tile Action Required Strip */}
      <section className="action-panel" aria-labelledby="act-req-h">
        <div className="card-h">
          <div className="card-h-title">
            <IconAlert size={16} style={{ color: totalActions > 0 ? "var(--warn-text)" : "var(--money-in)" }} />
            <h2 id="act-req-h">Action required</h2>
            <span className="badge">{totalActions}</span>
          </div>
          <a className="link" href="#/reports?tab=action">
            See all <IconArrowRight size={14} />
          </a>
        </div>

        <div className="action-strip">
          <a className={`action-tile ${lateCount > 0 ? "action-tile--bad" : "action-tile--ok"}`} href="#/reports?tab=action">
            <div className="action-tile-top">
              <span className="action-tile-num">{lateCount}</span>
              <IconClock size={17} />
            </div>
            <span className="action-tile-lbl">Loads running late</span>
          </a>

          <a className={`action-tile ${expiringCount > 0 ? "action-tile--warn" : "action-tile--ok"}`} href="#/compliance">
            <div className="action-tile-top">
              <span className="action-tile-num">{expiringCount}</span>
              <IconCompliance size={17} />
            </div>
            <span className="action-tile-lbl">Docs expiring or overdue</span>
          </a>

          <a className={`action-tile ${unassignedCount > 0 ? "action-tile--info" : "action-tile--ok"}`} href="#/dispatch">
            <div className="action-tile-top">
              <span className="action-tile-num">{unassignedCount}</span>
              <IconLoads size={17} />
            </div>
            <span className="action-tile-lbl">Unassigned loads</span>
          </a>

          {canMoney ? (
            <a className={`action-tile ${overdueInvCount > 0 ? "action-tile--bad" : "action-tile--ok"}`} href="#/invoices?tab=overdue">
              <div className="action-tile-top">
                <span className="action-tile-num">{overdueInvCount}</span>
                <IconDollar size={17} />
              </div>
              <span className="action-tile-lbl">Invoices overdue</span>
            </a>
          ) : (
            <a className="action-tile action-tile--info" href="#/commission">
              <div className="action-tile-top">
                <span className="action-tile-num">{snap?.counts.active_loads ?? 0}</span>
                <IconLoads size={17} />
              </div>
              <span className="action-tile-lbl">Active loads &amp; commission</span>
            </a>
          )}

          <a className={`action-tile ${reviewCount > 0 ? "action-tile--warn" : "action-tile--ok"}`} href="#/inbox">
            <div className="action-tile-top">
              <span className="action-tile-num">{reviewCount}</span>
              <IconInbox size={17} />
            </div>
            <span className="action-tile-lbl">Awaiting review</span>
          </a>
        </div>
      </section>

      {/* Getting Started Checklist */}
      {!hideChecklist && checkDone && (
        <section className="card" aria-labelledby="gs-h">
          <div className="card-h">
            <div>
              <h2 id="gs-h">Getting Started</h2>
              <p className="muted small">
                {Object.values(checkDone).filter(Boolean).length} of 6 steps complete — jump to any item to finish setup.
              </p>
            </div>
            <button
              type="button"
              className="link small"
              onClick={() => {
                setHideChecklist(true);
                try { localStorage.setItem("hc_hide_checklist", "1"); } catch { /* ignore */ }
              }}
            >
              Dismiss
            </button>
          </div>
          <div className="acts" style={{ flexWrap: "wrap", gap: 8 }}>
            {[
              [checkDone.company, "Company details & logo", canMoney ? "#/settings?tab=company" : "#/ops"],
              [checkDone.team, "Add office staff & roles", canMoney ? "#/team" : "#/ops"],
              [checkDone.truck, "Add your first truck", "#/fleet"],
              [checkDone.driver, "Add your first driver", "#/drivers"],
              [checkDone.load, "Book your first load", "#/load"],
              [checkDone.integration, "Connect ELD or QuickBooks", canMoney ? "#/settings?tab=integrations" : "#/ops"],
            ].map(([ok, lbl, href]) => (
              <a key={String(lbl)} href={String(href)} className="badge" style={{ textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 6, background: ok ? "#ECFDF5" : undefined, color: ok ? "#065F46" : undefined, borderColor: ok ? "#A7F3D0" : undefined }}>
                <StatusPill tone={ok ? "ok" : "warn"} label={ok ? "Done" : "To do"} />
                <span>{String(lbl)}</span>
              </a>
            ))}
          </div>
        </section>
      )}

      {/* 4 KPI Sparkline Cards (Financial roles) or Operational KPIs */}
      {canMoney ? (
        <section className="kpi-spark-grid" aria-label="4-week financial performance">
          <div className="kpi-spark-card">
            <div className="kpi-spark-head">
              <span className="kpi-spark-title">Revenue (4 wks)</span>
              {revDelta != null && (
                <span className={`kpi-delta ${revDelta >= 0 ? "kpi-delta--up" : "kpi-delta--down"}`}>
                  {revDelta >= 0 ? `+${revDelta}%` : `${revDelta}%`}
                </span>
              )}
            </div>
            <strong className="kpi-spark-val">{sum28 ? money(sum28.money_in_cents) : "$0"}</strong>
            <span className="kpi-spark-sub">{sum28 ? `${sum28.loads} loads delivered` : "Loading"}</span>
            <Sparkline values={sparkRev} tone="in" label="4-week revenue trend" />
          </div>

          <div className="kpi-spark-card">
            <div className="kpi-spark-head">
              <span className="kpi-spark-title">Net profit (4 wks)</span>
              {profDelta != null && (
                <span className={`kpi-delta ${profDelta >= 0 ? "kpi-delta--up" : "kpi-delta--down"}`}>
                  {profDelta >= 0 ? `+${profDelta}%` : `${profDelta}%`}
                </span>
              )}
            </div>
            <strong className={`kpi-spark-val ${sum28 && sum28.profit_cents < 0 ? "num-neg" : ""}`}>
              {sum28 ? money(sum28.profit_cents) : "$0"}
            </strong>
            <span className="kpi-spark-sub">{margin28 != null ? `${margin28}% margin` : "No revenue yet"}</span>
            <Sparkline values={sparkProfit} tone={sum28 && sum28.profit_cents < 0 ? "out" : "in"} label="4-week profit trend" />
          </div>

          <div className="kpi-spark-card">
            <div className="kpi-spark-head">
              <span className="kpi-spark-title">Rate per mile (4 wks)</span>
              {rpmDelta != null && (
                <span className={`kpi-delta ${rpmDelta >= 0 ? "kpi-delta--up" : "kpi-delta--down"}`}>
                  {rpmDelta >= 0 ? `+${rpmDelta}%` : `${rpmDelta}%`}
                </span>
              )}
            </div>
            <strong className="kpi-spark-val">{rpmCur != null ? fmtMoney(rpmCur, true) : "$0.00"}</strong>
            <span className="kpi-spark-sub">
              {rpmPrev != null ? `vs ${fmtMoney(rpmPrev, true)} prior 4 wks` : "Loaded rate average"}
            </span>
            <Sparkline values={sparkRpm.length ? sparkRpm : sparkRev} tone="navy" label="4-week rate per mile trend" />
          </div>

          <div className="kpi-spark-card">
            <div className="kpi-spark-head">
              <span className="kpi-spark-title">Unpaid invoices</span>
              <a className="badge" href="#/invoices?tab=open">{snap?.counts.ready_to_invoice ?? 0} ready</a>
            </div>
            <strong className="kpi-spark-val">{money(agingTotals.total)}</strong>
            <span className={`kpi-spark-sub ${agingTotals.overdue > 0 ? "num-neg" : ""}`}>
              {agingTotals.overdue > 0 ? `${money(agingTotals.overdue)} overdue` : "All open A/R current"}
            </span>
            <HorizontalAgingBars buckets={agingMiniBuckets} variant="compact" />
          </div>
        </section>
      ) : (
        <section className="kpi-spark-grid" aria-label="Operational summary">
          <div className="kpi">
            <span className="kpi-l">Active loads</span>
            <strong className="kpi-v">{snap?.counts.active_loads ?? 0}</strong>
          </div>
          <div className="kpi">
            <span className="kpi-l">Unassigned loads</span>
            <strong className={`kpi-v ${unassignedCount > 0 ? "warn" : "ok"}`}>{unassignedCount}</strong>
          </div>
          <div className="kpi">
            <span className="kpi-l">Inbox waiting</span>
            <strong className="kpi-v">{snap?.org.inbox_pending ?? 0}</strong>
          </div>
          <div className="kpi">
            <span className="kpi-l">Expiring compliance</span>
            <strong className={`kpi-v ${expiringCount > 0 ? "bad" : "ok"}`}>{expiringCount}</strong>
          </div>
        </section>
      )}

      {/* Charts Row: Profit Trend Combo Chart + Where Each $1 Goes Donut */}
      {canMoney && (
        <div className="ops-charts-grid">
          <section className="card" aria-labelledby="pt-h">
            <div className="card-h">
              <div className="card-h-title">
                <IconMoney size={16} />
                <h2 id="pt-h">Profit trend</h2>
              </div>
              <a className="link" href="#/money">Full money report <IconArrowRight size={14} /></a>
            </div>
            <ProfitTrendChart weeks={profitWeeks} />
          </section>

          <section className="card" aria-labelledby="dl-h">
            <div className="card-h">
              <div>
                <h2 id="dl-h">Where each $1 goes</h2>
                <p className="muted small">Last 90 days</p>
              </div>
              <a className="link" href="#/reports">By category <IconArrowRight size={14} /></a>
            </div>
            <DollarBreakdownDonut
              revenueCents={sum90?.money_in_cents ?? 0}
              profitCents={sum90?.profit_cents ?? 0}
              slices={dollarSlices}
            />
          </section>
        </div>
      )}

      {/* Compact Co-Pilot Quick Prompt Strip */}
      <section className="copilot-bar" aria-label="Ask Haulcheck Co-Pilot">
        <form
          className="copilot-bar-form-wrap"
          onSubmit={(e) => {
            e.preventDefault();
            askNow();
          }}
        >
          <div className="copilot-bar-form">
            <span className="copilot-badge"><IconSparkles size={14} /> Co-Pilot</span>
            <input
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Paste a rate confirmation, check driver conflicts, or draft a broker update…"
              aria-label="Ask Haulcheck Co-Pilot"
            />
            <button type="submit" className="btn btn-navy">Ask</button>
          </div>
          <div className="copilot-prompts">
            {QUICK_PROMPTS.map((q) => (
              <button key={q.label} type="button" className="chip-btn" onClick={() => askNow(q.prompt)}>
                {q.label}
              </button>
            ))}
          </div>
        </form>
      </section>

      {/* Live Fleet Pulse Map + Active Loads */}
      <div className="two">
        <section className="card" aria-labelledby="map-h">
          <div className="card-h">
            <div className="card-h-title">
              <IconTracking size={16} />
              <h2 id="map-h">Live fleet map</h2>
            </div>
            <a className="link" href="#/tracking">Open full map <IconArrowRight size={14} /></a>
          </div>
          <LiveMap
            pins={pins}
            height={280}
            onPick={(id) => {
              location.hash = `#/tracking?driver=${encodeURIComponent(id)}`;
            }}
            empty="Trucks appear here when drivers share GPS from the mobile app."
          />
          {pins.length > 0 && (
            <div className="row" aria-label="Tracked trucks">
              {pins.map((p) => (
                <a key={p.id} className="badge" href="#/tracking">
                  #{p.unit} {p.label.split(" (")[0]}
                  {p.speed_mph ? ` (${Math.round(p.speed_mph)} mph)` : ""}
                </a>
              ))}
            </div>
          )}
        </section>

        <section className="card" aria-labelledby="al-h">
          <div className="card-h">
            <div className="card-h-title">
              <IconFleet size={16} />
              <h2 id="al-h">Active loads</h2>
            </div>
            <a className="link" href="#/dispatch">Dispatch board <IconArrowRight size={14} /></a>
          </div>

          {!snap ? (
            <div className="skel" />
          ) : snap.active_loads.length === 0 ? (
            <div className="empty">No active loads right now. <a href="#/load">Create load</a></div>
          ) : (
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Load</th>
                    <th>Driver & next stop</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {snap.active_loads.slice(0, 6).map((l) => (
                    <tr key={l.id}>
                      <td>
                        <a href={`#/load?id=${l.id}`}><strong>{l.load_number}</strong></a>
                        <div className="muted small">{l.customer ?? "Direct"}</div>
                      </td>
                      <td>
                        <div>{l.drivers.length ? l.drivers.join(", ") : "Unassigned"}</div>
                        <div className="muted small">{l.next_stop || "Pending stop"}</div>
                      </td>
                      <td>
                        <StatusPill tone={loadTone(l.status)} label={l.status.replace(/_/g, " ")} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {canMoney && snap && snap.overdue_invoices.length > 0 && (
            <div className="note bad">
              <span>
                <IconFileText size={14} style={{ verticalAlign: "-2px", marginRight: "var(--space-2xs)" }} />
                {snap.overdue_invoices.length} overdue invoice(s) totaling{" "}
                <strong>{fmtMoney(snap.overdue_invoices.reduce((s, i) => s + i.balance_cents, 0))}</strong>
                {" "}last due {fmtDate(snap.overdue_invoices[0].due_on)}
              </span>
              <a className="link" href="#/invoices?tab=overdue">Collect</a>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
