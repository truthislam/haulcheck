import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { addDays, money, today, fmtShort, num } from "../lib/format";
import { downloadCSV } from "../lib/csv";
import { IconCheckCircle, IconDownload, StatusPill } from "../components/Icons";

type Row = {
  key_id: string | null; label: string; loads: number; miles: number; revenue_cents: number | null;
  driver_pay_cents: number | null; expense_cents: number | null; profit_cents: number | null; rate_per_mile: number | null;
};
type Action = { kind: string; severity: "high" | "medium"; label: string; detail: string; ref_id: string | null; route: string; due_on: string | null };

type ScoreRow = {
  driver_id: string; driver_name: string; employment_type: string; paid_outside_payroll: boolean;
  loads_count: number; loaded_miles: number; empty_miles: number; total_miles: number;
  revenue_cents: number; profit_cents: number; rpm_cents: number; on_time_pct: number | null;
  avg_detention_min: number; mpg: number | null; compliance_overdue: number; compliance_due_soon: number; score: number;
};

const TABS = [
  ["action", "Action Required"],
  ["scorecards", "Driver Scorecards"],
  ["trends", "Trend Analysis"],
  ["profitability", "Profitability"],
  ["carrier", "By carrier"],
  ["driver", "By driver"],
  ["truck", "By truck"],
  ["trailer", "By trailer"],
  ["customer", "By customer"],
  ["dispatcher", "By dispatcher"],
  ["lane", "By lane"],
] as const;
const NAME: Record<string, string> = { carrier: "Partner carrier", driver: "Driver", truck: "Truck", trailer: "Trailer", customer: "Customer", dispatcher: "Dispatcher", lane: "Lane" };

const KIND: Record<string, string> = {
  late_stop: "Late stop", no_driver: "Needs dispatch", missing_docs: "Paperwork", overdue_invoice: "Overdue invoice",
  carrier_pay: "Carrier pay", carrier_compliance: "Carrier COI", compliance: "Papers", maintenance: "Service",
};

export default function Reports({ org, tab, canMoney = true }: { org: string; tab: string | null; canMoney?: boolean }) {
  const visibleTabs = TABS.filter(([k]) => (k !== "trends" && k !== "profitability") || canMoney);
  const t = visibleTabs.some(([k]) => k === tab) ? tab! : "action";
  return (
    <div className="page-stack">
      <div className="head">
        <div>
          <h1>Reports</h1>
          <p className="muted">
            {canMoney
              ? "Operational alerts, driver scorecards, weekly trends, profitability, and performance breakdowns."
              : "Operational alerts, driver safety/on-time scorecards, and load volume by driver, truck, or lane."}
          </p>
        </div>
      </div>
      <nav className="subtabs" aria-label="Report views">
        {visibleTabs.map(([k, n]) => (
          <a key={k} className={`subtab${t === k ? " is-active" : ""}`} href={"#/reports?tab=" + k} aria-current={t === k ? "true" : undefined}>{n}</a>
        ))}
      </nav>
      {t === "action" ? <ActionRequired org={org} />
        : t === "scorecards" ? <DriverScorecards org={org} canMoney={canMoney} />
        : t === "trends" && canMoney ? <TrendAnalysis org={org} />
        : t === "profitability" && canMoney ? <ProfitabilityTab org={org} />
        : <Scorecard key={t} org={org} dim={t} canMoney={canMoney} />}
    </div>
  );
}

/* ---------------- Action Required ---------------- */
function ActionRequired({ org }: { org: string }) {
  const [rows, setRows] = useState<Action[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    (async () => {
      const { data, error } = await sb.rpc("action_required", { p_org: org });
      if (error) return setErr("Action Required could not be loaded. " + error.message);
      setErr(""); setRows(data as Action[]);
    })();
  }, [org]);
  const high = (rows ?? []).filter((r) => r.severity === "high").length;
  const med = (rows ?? []).length - high;
  return (
    <section className="card">
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {rows == null ? <div className="skel" style={{ height: 180 }} /> : !rows.length ? (
        <div className="empty">
          <h2><span className="card-h-title"><IconCheckCircle size={20} style={{ color: "var(--money-in)" }} /> Nothing needs attention</span></h2>
          <p className="muted">No late stops, unassigned loads, missing paperwork, overdue invoices, expiring papers, or service due.</p>
        </div>
      ) : (
        <>
          <div className="toolbar-group small">
            {!!high && <StatusPill tone="bad" label={`Needs action now (${high})`} />}
            {!!med && <StatusPill tone="warn" label={`Soon (${med})`} />}
          </div>
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>What</th><th>Details</th><th>Type</th><th>Date</th><th>Status</th></tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.kind + (r.ref_id ?? "") + i}>
                    <td data-l="What"><a href={r.route}>{r.label}</a></td>
                    <td data-l="Details">{r.detail}</td>
                    <td data-l="Type">{KIND[r.kind] ?? r.kind}</td>
                    <td data-l="Date">{r.due_on ? fmtShort(r.due_on) : "--"}</td>
                    <td data-l="Status">
                      <StatusPill tone={r.severity === "high" ? "bad" : "warn"} label={r.severity === "high" ? "Needs action now" : "Soon"} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

/* ---------------- Profit scorecard ---------------- */
const monthStart = () => today().slice(0, 8) + "01";
const rpm = (cents: number, miles: number) => (miles > 0 ? "$" + (cents / 100 / miles).toFixed(2) : "--");

function Scorecard({ org, dim, canMoney = true }: { org: string; dim: string; canMoney?: boolean }) {
  const [from, setFrom] = useState(monthStart);
  const [to, setTo] = useState(today);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    if (!from || !to || from > to) return setErr("Pick a start date on or before the end date.");
    const { data, error } = await sb.rpc("report_by", { p_org: org, p_dim: dim, p_from: from, p_to: to });
    if (error) return setErr("Report could not be loaded. " + error.message);
    setErr(""); setRows((data as Row[]).map((r) => ({ ...r, loads: Number(r.loads), miles: Number(r.miles), rate_per_mile: r.rate_per_mile == null ? null : Number(r.rate_per_mile) })));
  }, [org, dim, from, to]);
  useEffect(() => { load(); }, [load]);

  const list = rows ?? [];
  const tot = list.reduce((a, r) => ({
    loads: a.loads + r.loads, miles: a.miles + r.miles,
    rev: a.rev + (r.revenue_cents ?? 0), pay: a.pay + (r.driver_pay_cents ?? 0),
    exp: a.exp + (r.expense_cents ?? 0), profit: a.profit + (r.profit_cents ?? 0),
  }), { loads: 0, miles: 0, rev: 0, pay: 0, exp: 0, profit: 0 });
  const name = NAME[dim];
  const exportIt = () => downloadCSV(`report-${dim}-${from}-to-${to}.csv`, canMoney ? [
    [name, "Loads", "Miles", "Revenue", "Driver pay", "Expenses", "Profit", "Revenue per mile"],
    ...list.map((r) => [r.label, r.loads, r.miles, ((r.revenue_cents ?? 0) / 100).toFixed(2), ((r.driver_pay_cents ?? 0) / 100).toFixed(2),
      ((r.expense_cents ?? 0) / 100).toFixed(2), ((r.profit_cents ?? 0) / 100).toFixed(2), r.rate_per_mile == null ? "" : (r.rate_per_mile / 100).toFixed(2)]),
  ] : [
    [name, "Loads", "Miles"],
    ...list.map((r) => [r.label, r.loads, r.miles]),
  ]);
  const link = (r: Row) => !r.key_id ? r.label
    : dim === "driver" ? <a href={"#/rec?kind=driver&id=" + r.key_id}>{r.label}</a>
    : dim === "carrier" ? <a href={"#/rec?kind=carrier&id=" + r.key_id}>{r.label}</a>
    : dim === "truck" || dim === "trailer" ? <a href={"#/rec?kind=" + dim + "&id=" + r.key_id}>{r.label}</a>
    : dim === "customer" ? <a href={"#/rec?kind=customer&id=" + r.key_id}>{r.label}</a>
    : r.label;

  return (
    <div className="page-stack">
      <div className="toolbar-card">
        <div className="toolbar-group">
          <div className="toolbar-field"><label htmlFor="rp-from">From</label><input id="rp-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="toolbar-field"><label htmlFor="rp-to">To</label><input id="rp-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <p className="small muted" style={{ margin: 0 }}>
            Dated by earned date; cancelled loads excluded. {dim === "driver" && "Team loads split by leg miles."}
            {canMoney && " Profit deducts factoring fees when configured in Settings."}
          </p>
        </div>
        <div className="toolbar-group">
          <button type="button" className="btn" onClick={exportIt} disabled={!list.length}><IconDownload size={14} /> Download CSV</button>
        </div>
      </div>
      <section className="card">
        {err && <p className="note note-bad" role="alert">{err}</p>}
        {rows == null ? <div className="skel" style={{ height: 180 }} /> : !list.length ? (
          <div className="empty"><h2>No loads in these dates</h2><p className="muted">Pick a wider date range, or add loads to inspect activity.</p></div>
        ) : (
          <div className="scroll">
            <table className="tbl stack">
              <thead>
                <tr>
                  <th>{name}</th><th className="num">Loads</th><th className="num">Miles</th>
                  {canMoney && <><th className="num">Revenue</th><th className="num">Driver pay</th><th className="num">Expenses</th><th className="num">Profit</th><th className="num">$/mi</th></>}
                </tr>
              </thead>
              <tbody>
                {list.map((r, i) => {
                  const prof = r.profit_cents ?? 0;
                  return (
                    <tr key={(r.key_id ?? r.label) + i}>
                      <td data-l={name}>{link(r)}</td>
                      <td data-l="Loads" className="num">{num(r.loads)}</td>
                      <td data-l="Miles" className="num">{num(r.miles)}</td>
                      {canMoney && (
                        <>
                          <td data-l="Revenue" className="num">{money(r.revenue_cents ?? 0)}</td>
                          <td data-l="Driver pay" className="num">{money(r.driver_pay_cents ?? 0)}</td>
                          <td data-l="Expenses" className="num">{money(r.expense_cents ?? 0)}</td>
                          <td data-l="Profit" className="num" style={{ color: prof < 0 ? "var(--money-out)" : undefined, fontWeight: 600 }}>
                            {prof < 0 ? `${money(prof)} loss` : money(prof)}
                          </td>
                          <td data-l="$/mi" className="num">{r.rate_per_mile == null ? "--" : "$" + (r.rate_per_mile / 100).toFixed(2)}</td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td data-l={name}>Total</td>
                  <td data-l="Loads" className="num">{num(Math.round(tot.loads * 100) / 100)}</td>
                  <td data-l="Miles" className="num">{num(Math.round(tot.miles))}</td>
                  {canMoney && (
                    <>
                      <td data-l="Revenue" className="num">{money(tot.rev)}</td>
                      <td data-l="Driver pay" className="num">{money(tot.pay)}</td>
                      <td data-l="Expenses" className="num">{money(tot.exp)}</td>
                      <td data-l="Profit" className="num">{money(tot.profit)}</td>
                      <td data-l="$/mi" className="num">{rpm(tot.rev, tot.miles)}</td>
                    </>
                  )}
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

/* ---------------- Driver performance scorecards ---------------- */
function DriverScorecards({ org, canMoney = true }: { org: string; canMoney?: boolean }) {
  const [from, setFrom] = useState(monthStart);
  const [to, setTo] = useState(today);
  const [rows, setRows] = useState<ScoreRow[] | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    if (!from || !to || from > to) return setErr("Pick a start date on or before the end date.");
    const { data, error } = await sb.rpc("driver_scorecards", { p_org: org, p_from: from, p_to: to });
    if (error) return setErr("Driver scorecards could not be loaded. " + error.message);
    setErr("");
    setRows((data ?? []) as ScoreRow[]);
  }, [org, from, to]);
  useEffect(() => { load(); }, [load]);

  const list = rows ?? [];
  const exportCsv = () => downloadCSV(`driver-scorecards-${from}-to-${to}.csv`, canMoney ? [
    ["Driver", "Score", "Loads", "Total miles", "Revenue", "Profit", "RPM", "On-time %", "MPG", "Avg detention (min)", "Compliance overdue"],
    ...list.map((r) => [
      r.driver_name, r.score, r.loads_count, r.total_miles, (r.revenue_cents / 100).toFixed(2), (r.profit_cents / 100).toFixed(2),
      r.rpm_cents ? (r.rpm_cents / 100).toFixed(2) : "", r.on_time_pct ?? "", r.mpg ?? "", r.avg_detention_min, r.compliance_overdue,
    ]),
  ] : [
    ["Driver", "Score", "Loads", "Total miles", "On-time %", "MPG", "Avg detention (min)", "Compliance overdue"],
    ...list.map((r) => [
      r.driver_name, r.score, r.loads_count, r.total_miles, r.on_time_pct ?? "", r.mpg ?? "", r.avg_detention_min, r.compliance_overdue,
    ]),
  ]);

  return (
    <div className="page-stack">
      <div className="toolbar-card">
        <div className="toolbar-group">
          <div className="toolbar-field"><label htmlFor="sc-from">From</label><input id="sc-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="toolbar-field"><label htmlFor="sc-to">To</label><input id="sc-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <p className="small muted" style={{ margin: 0 }}>Weights: on-time arrivals (60%), active compliance docs (25%), completed hauls (15%).</p>
        </div>
        <div className="toolbar-group">
          <button type="button" className="btn" onClick={exportCsv} disabled={!list.length}><IconDownload size={14} /> Download CSV</button>
        </div>
      </div>
      <section className="card">
        {err && <p className="note note-bad" role="alert">{err}</p>}
        {rows == null ? <div className="skel" style={{ height: 180 }} /> : !list.length ? (
          <div className="empty"><h2>No drivers found</h2><p className="muted">Add drivers under Team to track on-time delivery, MPG, and compliance.</p></div>
        ) : (
          <div className="scroll">
            <table className="tbl stack">
              <thead>
                <tr>
                  <th>Driver</th><th className="num">Score</th><th className="num">Loads</th><th className="num">Miles</th>
                  <th className="num">On-time</th><th className="num">MPG</th><th className="num">Avg det.</th><th>Papers</th>
                  {canMoney && <><th className="num">Revenue</th><th className="num">$/mi</th></>}
                </tr>
              </thead>
              <tbody>
                {list.map((r) => {
                  const score = Number.isFinite(Number(r.score)) ? Math.round(Number(r.score)) : 0;
                  const loadsCount = Number.isFinite(Number(r.loads_count)) ? Number(r.loads_count) : 0;
                  const totalMiles = Number.isFinite(Number(r.total_miles)) ? Math.round(Number(r.total_miles)) : 0;
                  return (
                    <tr key={r.driver_id}>
                      <td data-l="Driver">
                        <a href={`#/rec?kind=driver&id=${r.driver_id}`}><b>{r.driver_name}</b></a>
                        {r.paid_outside_payroll && <div className="small muted">Paid outside payroll</div>}
                      </td>
                      <td data-l="Score" className="num">
                        <StatusPill tone={score >= 85 ? "ok" : score >= 65 ? "warn" : "bad"} label={String(score)} />
                      </td>
                      <td data-l="Loads" className="num">{loadsCount}</td>
                      <td data-l="Miles" className="num">{num(totalMiles)}</td>
                      <td data-l="On-time" className="num">{r.on_time_pct == null ? "--" : `${r.on_time_pct}%`}</td>
                      <td data-l="MPG" className="num">{r.mpg == null ? "--" : Number(r.mpg).toFixed(2)}</td>
                      <td data-l="Avg det." className="num">{r.avg_detention_min ? `${Math.round(Number(r.avg_detention_min))}m` : "--"}</td>
                      <td data-l="Papers">
                        {r.compliance_overdue > 0 ? <StatusPill tone="bad" label={`${r.compliance_overdue} expired`} />
                          : r.compliance_due_soon > 0 ? <StatusPill tone="warn" label={`${r.compliance_due_soon} soon`} />
                          : <StatusPill tone="ok" label="OK" />}
                      </td>
                      {canMoney && (
                        <>
                          <td data-l="Revenue" className="num">{money(r.revenue_cents)}</td>
                          <td data-l="$/mi" className="num">{r.rpm_cents ? money(r.rpm_cents, true) : "--"}</td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

/* ---------------- Trend Analysis ---------------- */
type WeekBucket = { week: string; loads: number; miles: number; revenueCents: number; fuelCents: number; expenseCents: number };

function weekMonday(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  if (!m) return ymd.slice(0, 10);
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const dow = (dt.getUTCDay() + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - dow);
  return dt.toISOString().slice(0, 10);
}

function TrendAnalysis({ org }: { org: string }) {
  const [from, setFrom] = useState(() => addDays(today(), -55));
  const [to, setTo] = useState(today);
  const [weeks, setWeeks] = useState<WeekBucket[] | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    if (!from || !to || from > to) return setErr("Pick a start date on or before the end date.");
    const [lRes, fRes, eRes] = await Promise.all([
      sb.from("loads").select("earned_on,loaded_miles,empty_miles,linehaul_cents,fuel_surcharge_cents,status")
        .eq("org_id", org).neq("status", "cancelled").gte("earned_on", from).lte("earned_on", to),
      sb.from("fuel_purchases").select("purchased_at,total_cents")
        .eq("org_id", org).gte("purchased_at", from + "T00:00:00").lte("purchased_at", to + "T23:59:59"),
      sb.from("expenses").select("spent_on,amount_cents")
        .eq("org_id", org).gte("spent_on", from).lte("spent_on", to),
    ]);
    const firstErr = lRes.error || fRes.error || eRes.error;
    if (firstErr) return setErr(firstErr.message);
    const map = new Map<string, WeekBucket>();
    const ensure = (w: string) => {
      let b = map.get(w);
      if (!b) { b = { week: w, loads: 0, miles: 0, revenueCents: 0, fuelCents: 0, expenseCents: 0 }; map.set(w, b); }
      return b;
    };
    for (const r of (lRes.data ?? []) as { earned_on: string; loaded_miles: number | null; empty_miles: number | null; linehaul_cents: number; fuel_surcharge_cents: number }[]) {
      if (!r.earned_on) continue;
      const b = ensure(weekMonday(r.earned_on));
      b.loads += 1;
      b.miles += Number(r.loaded_miles ?? 0) + Number(r.empty_miles ?? 0);
      b.revenueCents += Number(r.linehaul_cents ?? 0) + Number(r.fuel_surcharge_cents ?? 0);
    }
    for (const r of (fRes.data ?? []) as { purchased_at: string; total_cents: number }[]) {
      if (!r.purchased_at) continue;
      ensure(weekMonday(r.purchased_at.slice(0, 10))).fuelCents += Number(r.total_cents ?? 0);
    }
    for (const r of (eRes.data ?? []) as { spent_on: string; amount_cents: number }[]) {
      if (!r.spent_on) continue;
      ensure(weekMonday(r.spent_on)).expenseCents += Number(r.amount_cents ?? 0);
    }
    setErr("");
    setWeeks([...map.values()].sort((a, b) => a.week.localeCompare(b.week)));
  }, [org, from, to]);
  useEffect(() => { load(); }, [load]);

  const list = weeks ?? [];
  const maxRev = Math.max(1, ...list.map((w) => Math.max(w.revenueCents, w.fuelCents + w.expenseCents)));
  const exportCsv = () => downloadCSV(`trend-analysis-${from}-to-${to}.csv`, [
    ["Week of", "Loads", "Miles", "Revenue", "Fuel", "Expenses", "Net before payroll", "$/mi"],
    ...list.map((w) => {
      const net = w.revenueCents - w.fuelCents - w.expenseCents;
      return [w.week, w.loads, Math.round(w.miles), (w.revenueCents / 100).toFixed(2), (w.fuelCents / 100).toFixed(2),
        (w.expenseCents / 100).toFixed(2), (net / 100).toFixed(2), w.miles > 0 ? (w.revenueCents / 100 / w.miles).toFixed(2) : ""];
    }),
  ]);

  return (
    <div className="page-stack">
      <div className="toolbar-card">
        <div className="toolbar-group">
          <div className="toolbar-field"><label htmlFor="tr-from">From</label><input id="tr-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="toolbar-field"><label htmlFor="tr-to">To</label><input id="tr-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <p className="small muted" style={{ margin: 0 }}>Weekly trend of freight revenue, fuel purchases, expenses, and RPM.</p>
        </div>
        <div className="toolbar-group">
          <button type="button" className="btn" onClick={exportCsv} disabled={!list.length}><IconDownload size={14} /> Download CSV</button>
        </div>
      </div>
      <section className="card">
        {err && <p className="note note-bad" role="alert">{err}</p>}
        {weeks == null ? <div className="skel" style={{ height: 180 }} /> : !list.length ? (
          <div className="empty"><h2>No weekly activity in these dates</h2><p className="muted">Adjust your date range to inspect multi-week trends.</p></div>
        ) : (
          <div className="page-stack">
            <div style={{ display: "grid", gap: 10 }}>
              {list.map((w) => {
                const revW = Math.round((w.revenueCents / maxRev) * 100);
                const costW = Math.round(((w.fuelCents + w.expenseCents) / maxRev) * 100);
                return (
                  <div key={w.week} style={{ display: "grid", gridTemplateColumns: "92px 1fr 120px", gap: 12, alignItems: "center" }}>
                    <span className="small muted">Wk {fmtShort(w.week)}</span>
                    <div style={{ display: "grid", gap: 4 }}>
                      <div style={{ height: 8, borderRadius: 4, background: "var(--surface-2)" }}>
                        <div style={{ width: `${revW}%`, height: "100%", borderRadius: 4, background: "var(--money-in)" }} title={`Revenue ${money(w.revenueCents)}`} />
                      </div>
                      <div style={{ height: 6, borderRadius: 4, background: "var(--surface-2)" }}>
                        <div style={{ width: `${costW}%`, height: "100%", borderRadius: 4, background: "var(--money-out)" }} title={`Fuel + Exp ${money(w.fuelCents + w.expenseCents)}`} />
                      </div>
                    </div>
                    <span className="num small"><b>{money(w.revenueCents)}</b></span>
                  </div>
                );
              })}
            </div>
            <div className="scroll">
              <table className="tbl stack">
                <thead>
                  <tr><th>Week of</th><th className="num">Loads</th><th className="num">Miles</th><th className="num">Revenue</th><th className="num">Fuel</th><th className="num">Expenses</th><th className="num">$/mi</th></tr>
                </thead>
                <tbody>
                  {list.map((w) => (
                    <tr key={w.week}>
                      <td data-l="Week">{fmtShort(w.week)}</td>
                      <td data-l="Loads" className="num">{num(w.loads)}</td>
                      <td data-l="Miles" className="num">{num(Math.round(w.miles))}</td>
                      <td data-l="Revenue" className="num">{money(w.revenueCents)}</td>
                      <td data-l="Fuel" className="num">{money(w.fuelCents)}</td>
                      <td data-l="Expenses" className="num">{money(w.expenseCents)}</td>
                      <td data-l="$/mi" className="num">{rpm(w.revenueCents, w.miles)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

/* ---------------- Load Profitability ---------------- */
type ProfitJoined = {
  load_id: string; load_number: string; earned_on: string | null; customer_name: string; dispatch_mode: string;
  total_miles: number; revenue_cents: number; driver_pay_cents: number; carrier_pay_cents: number;
  expense_cents: number; factoring_fee_cents: number; margin_cents: number;
};

function ProfitabilityTab({ org }: { org: string }) {
  const [from, setFrom] = useState(monthStart);
  const [to, setTo] = useState(today);
  const [modeFilter, setModeFilter] = useState<"all" | "fleet" | "brokered">("all");
  const [rows, setRows] = useState<ProfitJoined[] | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    if (!from || !to || from > to) return setErr("Pick a start date on or before the end date.");
    const [pRes, lRes] = await Promise.all([
      sb.from("load_profit").select("load_id,load_number,revenue_cents,driver_pay_cents,expense_cents,carrier_pay_cents,factoring_fee_cents,margin_cents,total_miles,dispatch_mode")
        .eq("org_id", org),
      sb.from("loads").select("id,earned_on,status,customer:customers(name)")
        .eq("org_id", org).neq("status", "cancelled").gte("earned_on", from).lte("earned_on", to),
    ]);
    const firstErr = pRes.error || lRes.error;
    if (firstErr) return setErr(firstErr.message);
    const meta = new Map<string, { earned_on: string | null; customer_name: string }>();
    for (const l of (lRes.data ?? []) as { id: string; earned_on: string | null; customer?: { name: string } | { name: string }[] | null }[]) {
      const cname = Array.isArray(l.customer) ? (l.customer[0]?.name ?? "--") : (l.customer?.name ?? "--");
      meta.set(l.id, { earned_on: l.earned_on, customer_name: cname });
    }
    const joined: ProfitJoined[] = [];
    for (const p of (pRes.data ?? []) as Omit<ProfitJoined, "earned_on" | "customer_name">[]) {
      const m = meta.get(p.load_id);
      if (!m) continue;
      joined.push({
        ...p,
        earned_on: m.earned_on,
        customer_name: m.customer_name,
        total_miles: Number(p.total_miles ?? 0),
        revenue_cents: Number(p.revenue_cents ?? 0),
        driver_pay_cents: Number(p.driver_pay_cents ?? 0),
        carrier_pay_cents: Number(p.carrier_pay_cents ?? 0),
        expense_cents: Number(p.expense_cents ?? 0),
        factoring_fee_cents: Number(p.factoring_fee_cents ?? 0),
        margin_cents: Number(p.margin_cents ?? 0),
      });
    }
    joined.sort((a, b) => (b.earned_on ?? "").localeCompare(a.earned_on ?? ""));
    setErr(""); setRows(joined);
  }, [org, from, to]);
  useEffect(() => { load(); }, [load]);

  const list = (rows ?? []).filter((r) => modeFilter === "all" || r.dispatch_mode === modeFilter);
  const totRev = list.reduce((s, r) => s + r.revenue_cents, 0);
  const totFact = list.reduce((s, r) => s + r.factoring_fee_cents, 0);
  const totMargin = list.reduce((s, r) => s + r.margin_cents, 0);
  const pct = totRev > 0 ? Math.round((totMargin / totRev) * 1000) / 10 : 0;

  const exportCsv = () => downloadCSV(`profitability-${from}-to-${to}.csv`, [
    ["Load", "Earned on", "Customer", "Mode", "Miles", "Revenue", "Driver/Carrier pay", "Expenses", "Factoring fee", "Net margin", "Margin %"],
    ...list.map((r) => {
      const mp = r.revenue_cents > 0 ? ((r.margin_cents / r.revenue_cents) * 100).toFixed(1) : "";
      return [r.load_number, r.earned_on ?? "", r.customer_name, r.dispatch_mode, r.total_miles,
        (r.revenue_cents / 100).toFixed(2), ((r.driver_pay_cents + r.carrier_pay_cents) / 100).toFixed(2),
        (r.expense_cents / 100).toFixed(2), (r.factoring_fee_cents / 100).toFixed(2), (r.margin_cents / 100).toFixed(2), mp];
    }),
  ]);

  return (
    <div className="page-stack">
      <div className="toolbar-card">
        <div className="toolbar-group">
          <div className="toolbar-field"><label htmlFor="pr-from">From</label><input id="pr-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="toolbar-field"><label htmlFor="pr-to">To</label><input id="pr-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <div className="toolbar-field">
            <label htmlFor="pr-mode">Mode</label>
            <select id="pr-mode" value={modeFilter} onChange={(e) => setModeFilter(e.target.value as "all" | "fleet" | "brokered")}>
              <option value="all">All loads</option>
              <option value="fleet">Company fleet</option>
              <option value="brokered">Brokered</option>
            </select>
          </div>
        </div>
        <div className="toolbar-group">
          <button type="button" className="btn" onClick={exportCsv} disabled={!list.length}><IconDownload size={14} /> Download CSV</button>
        </div>
      </div>

      <div className="kpis">
        <div className="tile"><div className="k">Loads</div><div className="v">{num(list.length)}</div></div>
        <div className="tile"><div className="k">Gross revenue</div><div className="v">{money(totRev)}</div></div>
        <div className="tile"><div className="k">Factoring fees</div><div className="v">{money(totFact)}</div></div>
        <div className="tile"><div className="k">Net margin</div><div className="v">{money(totMargin)} ({pct}%)</div></div>
      </div>

      <section className="card">
        {err && <p className="note note-bad" role="alert">{err}</p>}
        {rows == null ? <div className="skel" style={{ height: 180 }} /> : !list.length ? (
          <div className="empty"><h2>No loads in this period</h2><p className="muted">Try another date range or dispatch mode.</p></div>
        ) : (
          <div className="scroll">
            <table className="tbl stack">
              <thead>
                <tr><th>Load</th><th>Date</th><th>Customer</th><th>Mode</th><th className="num">Revenue</th><th className="num">Pay + Exp</th><th className="num">Factoring</th><th className="num">Margin</th><th className="num">%</th></tr>
              </thead>
              <tbody>
                {list.map((r) => {
                  const costs = r.driver_pay_cents + r.carrier_pay_cents + r.expense_cents;
                  const mPct = r.revenue_cents > 0 ? Math.round((r.margin_cents / r.revenue_cents) * 1000) / 10 : 0;
                  return (
                    <tr key={r.load_id}>
                      <td data-l="Load"><a href={`#/load?id=${r.load_id}`}><b>{r.load_number}</b></a></td>
                      <td data-l="Date">{r.earned_on ? fmtShort(r.earned_on) : "--"}</td>
                      <td data-l="Customer">{r.customer_name}</td>
                      <td data-l="Mode">{r.dispatch_mode === "brokered" ? "Brokered" : "Fleet"}</td>
                      <td data-l="Revenue" className="num">{money(r.revenue_cents)}</td>
                      <td data-l="Pay + Exp" className="num">{money(costs)}</td>
                      <td data-l="Factoring" className="num">{money(r.factoring_fee_cents)}</td>
                      <td data-l="Margin" className="num" style={{ color: r.margin_cents < 0 ? "var(--money-out)" : "var(--money-in)", fontWeight: 600 }}>{money(r.margin_cents)}</td>
                      <td data-l="%" className="num">{mPct}%</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
