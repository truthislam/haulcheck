import { useCallback, useEffect, useMemo, useState } from "react";
import { sb } from "../supabase";
import { money, today, fmtShort, addDays, weekStart, label } from "../lib/format";
import {
  IconCheckCircle,
  IconClock,
  IconFileText,
  IconRefresh,
  IconSettlements,
  IconSliders,
  StatusPill,
  initialsOf,
} from "../components/Icons";

type Who = { first_name: string | null; last_name: string | null } | null;
type Stl = {
  id: string; number: string; status: string; period_start: string; period_end: string;
  driver_id: string | null; member_id: string | null; gross_cents: number; reimbursement_cents: number;
  deduction_cents: number; net_cents: number; paid_at: string | null; approved_at: string | null;
  replaces_id?: string | null; supersedes_id?: string | null;
  drivers: Who; members: Who;
};
type Pending = { driver_id: string; driver_name: string; employment_type: string; has_profile: boolean; loads: number; expenses: number; last_period_end: string | null; open_drafts: number };
type Profile = { id: string; name: string; applies_to: string; team_split: number | null; is_default: boolean; pay_rules: Rule[] };
type Rule = { id: string; kind: string; rate_cents: number | null; pct: number | null; pct_basis: string | null; min_cents: number | null; free_units: number | null; effective_from: string; effective_to: string | null };
type Person = { id: string; first_name: string | null; last_name: string | null; pay_profile_id: string | null; employment_type?: string; role?: string; paid_outside_payroll?: boolean; pay_profiles?: { name: string; applies_to: string } | null };
type Rec = { id: string; driver_id: string | null; kind: string; direction: string; description: string | null; amount_cents: number | null; per_mile_cents?: number | null; frequency: string; balance_target_cents: number | null; balance_cents: number; starts_on: string; ends_on: string | null; active: boolean };
type DisputeRow = { id: string; settlement_id: string; settlement_line_id: string; driver_id: string; reason: string; status: string; resolution_note: string | null; created_at: string; drivers?: Who; settlements?: { number: string } | null };
type Line = {
  id: string; direction: string; description: string; load_id: string | null; deduction_kind: string | null; quantity: number | null;
  unit_rate_cents: number | null; amount_cents: number; calc_trace: { text?: string } | null; disputed: boolean; dispute_note: string | null;
  recurring_item_id: string | null; loads: { load_number: string } | null;
};

const cents = (s: string) => Math.round(parseFloat(s.replace(/[$,\s]/g, "") || "0") * 100);
const nm = (w: Who) => [w?.first_name, w?.last_name].filter(Boolean).join(" ") || "Unnamed";
const who = (s: Pick<Stl, "drivers" | "members" | "member_id">) => (s.member_id ? nm(s.members) + " (commission)" : nm(s.drivers));
const lastWeek = () => { const e = addDays(weekStart(today()), -1); return [addDays(e, -6), e] as const; };

const RULE_KINDS: [string, string][] = [
  ["per_loaded_mile", "Per loaded mile"], ["per_empty_mile", "Per empty mile"], ["per_total_mile", "Per mile (all)"],
  ["revenue_pct", "% of load revenue"], ["flat_per_load", "Flat per load"], ["per_stop", "Per extra stop"],
  ["detention_hourly", "Detention per hour"], ["layover_flat", "Layover"], ["per_day", "Per day"], ["per_hour", "Per hour"],
  ["fsc_pct", "% of fuel surcharge"], ["commission_pct", "Dispatcher commission %"], ["weekly_flat", "Weekly salary"],
];
const ruleName = (k: string) => RULE_KINDS.find(([v]) => v === k)?.[1] ?? label(k);
const isPct = (k: string) => k.endsWith("pct");
const DED_KINDS = [
  "fuel", "fuel_advance", "cash_advance", "insurance", "occupational_acc", "eld", "ifta", "plates", "truck_lease", "trailer_rental",
  "escrow", "maintenance_reserve", "tolls", "factoring_fee", "dispatch_fee", "damage_claim", "chargeback", "repairs", "tires",
  "def", "lumper", "scale", "parking", "permits", "hvut", "truck_payment", "phone", "other",
];
const FREQ: [string, string][] = [["weekly", "Every week"], ["biweekly", "Every 2 weeks"], ["semimonthly", "Twice a month"], ["monthly", "Monthly"]];
const METHODS: [string, string][] = [["ach", "ACH"], ["check", "Check"], ["wire", "Wire"], ["cash", "Cash"], ["card", "Card"], ["other", "Other"]];
const EMP: Record<string, string> = { company_driver: "Company driver", owner_operator: "Owner-operator", lease_purchase: "Lease-purchase" };

export function StlStatus({ s }: { s: string }) {
  if (s === "paid") return <StatusPill tone="ok" label="Paid" />;
  if (s === "approved") return <StatusPill tone="info" label="Reviewed" />;
  if (s === "void") return <StatusPill tone="neutral" label="Void" />;
  return <StatusPill tone="warn" label="In review" />;
}

const TABS = [
  ["due", "Pending"],
  ["draft", "In Review"],
  ["approved", "Reviewed"],
  ["paid", "Paid"],
  ["void", "Void"],
  ["setup", "Pay setup"],
] as const;

type RoleFilter = "all" | "driver" | "owner" | "staff";
type StatusFilter = "all" | "actionable" | "draft" | "clean";

/* Pay Center: whole team settlements stage by stage, role filters, YTD paid, and pay plans. */
export default function Settlements({ org, tab, canEdit, say }: { org: string; tab: string | null; canEdit: boolean; say: (m: string) => void }) {
  const t = TABS.some(([k]) => k === tab) ? tab! : "due";
  const [rows, setRows] = useState<Stl[] | null>(null);
  const [due, setDue] = useState<Pending[]>([]);
  const [staff, setStaff] = useState<Person[]>([]);
  const [disputes, setDisputes] = useState<DisputeRow[]>([]);
  const [resNote, setResNote] = useState<Record<string, string>>({});
  const [staffIn, setStaffIn] = useState<Record<string, { hours: string; days: string }>>({});
  const [includeFuel, setIncludeFuel] = useState(true);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [lw0, lw1] = lastWeek();
  const [start, setStart] = useState(lw0);
  const [end, setEnd] = useState(lw1);
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [searchQ, setSearchQ] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sortBy, setSortBy] = useState<"pending" | "ytd" | "name">("pending");

  const loadAll = useCallback(async () => {
    const [s, p, m, dq] = await Promise.all([
      sb.from("settlements").select("id, number, status, period_start, period_end, driver_id, member_id, gross_cents, reimbursement_cents, deduction_cents, net_cents, paid_at, approved_at, replaces_id, supersedes_id, drivers(first_name, last_name), members!settlements_member_id_fkey(first_name, last_name)")
        .eq("org_id", org).order("period_end", { ascending: false }).order("created_at", { ascending: false }).limit(1000),
      sb.rpc("pay_pending", { p_org: org, p_end: end }),
      sb.from("members").select("id, first_name, last_name, pay_profile_id, role, pay_profiles(name, applies_to)").eq("org_id", org).is("archived_at", null).not("pay_profile_id", "is", null),
      sb.from("settlement_disputes").select("id, settlement_id, settlement_line_id, driver_id, reason, status, resolution_note, created_at, drivers(first_name, last_name), settlements(number)").eq("org_id", org).eq("status", "open").order("created_at", { ascending: false }),
    ]);
    const e = s.error ?? p.error ?? m.error;
    if (e) return setErr("Pay could not be loaded. " + e.message);
    setErr("");
    setRows(s.data as unknown as Stl[]);
    setDue((p.data ?? []) as Pending[]);
    setStaff((m.data ?? []) as unknown as Person[]);
    if (!dq.error && dq.data) setDisputes(dq.data as unknown as DisputeRow[]);
  }, [org, end]);
  useEffect(() => { loadAll(); }, [loadAll]);

  const buildDriver = async (driverId: string) => {
    if (start > end) return setErr("The pay period starts after it ends.");
    setBusy(true);
    const { data, error } = await sb.rpc("build_settlement_full", {
      p_org: org, p_driver: driverId, p_start: start, p_end: end, p_include_fuel: includeFuel, p_notes: null, p_supersedes: null,
    });
    setBusy(false);
    if (error) return setErr("The statement was not built. " + error.message);
    say("Draft statement built. Check it, then approve.");
    location.hash = "#/settlement?id=" + data;
  };

  const buildStaff = async (memberId: string) => {
    if (start > end) return setErr("The pay period starts after it ends.");
    const inp = staffIn[memberId] ?? { hours: "", days: "" };
    setBusy(true);
    const { data, error } = await sb.rpc("build_staff_settlement", {
      p_org: org, p_member: memberId, p_start: start, p_end: end,
      p_hours: inp.hours ? Number(inp.hours) : null, p_days: inp.days ? Number(inp.days) : null, p_notes: null,
    });
    setBusy(false);
    if (error) return setErr("The staff statement was not built. " + error.message);
    say("Staff statement built. Check it, then approve.");
    location.hash = "#/settlement?id=" + data;
  };

  const resolveDispute = async (id: string, status: "resolved" | "dismissed") => {
    setBusy(true); setErr("");
    const { error } = await sb.rpc("resolve_settlement_dispute", { p_id: id, p_status: status, p_note: resNote[id] || null });
    setBusy(false);
    if (error) return setErr("Could not update dispute. " + error.message);
    say(status === "resolved" ? "Dispute marked resolved." : "Dispute dismissed.");
    await loadAll();
  };

  const ytdByPerson = useMemo(() => {
    const map = new Map<string, number>();
    const yr = today().slice(0, 4);
    for (const r of rows ?? []) {
      if (r.status !== "paid") continue;
      if (r.period_end && !r.period_end.startsWith(yr) && r.paid_at && !r.paid_at.startsWith(yr)) continue;
      const pid = r.driver_id ?? r.member_id;
      if (!pid) continue;
      map.set(pid, (map.get(pid) ?? 0) + Number(r.net_cents ?? 0));
    }
    return map;
  }, [rows]);

  const count = (k: string) => (
    k === "due" ? due.filter((d) => d.loads + d.expenses > 0).length
    : k === "setup" ? 0
    : (rows ?? []).filter((r) => r.status === k).length
  );

  const qLower = searchQ.trim().toLowerCase();

  const filteredDueDrivers = useMemo(() => {
    const list = due.filter((d) => {
      if (roleFilter === "staff") return false;
      if (roleFilter === "driver" && d.employment_type === "owner_operator") return false;
      if (roleFilter === "owner" && d.employment_type !== "owner_operator") return false;
      if (qLower && !d.driver_name.toLowerCase().includes(qLower)) return false;
      const pend = d.loads + d.expenses;
      if (statusFilter === "actionable" && pend === 0) return false;
      if (statusFilter === "draft" && d.open_drafts === 0) return false;
      if (statusFilter === "clean" && pend > 0) return false;
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortBy === "name") return a.driver_name.localeCompare(b.driver_name);
      if (sortBy === "ytd") return (ytdByPerson.get(b.driver_id) ?? 0) - (ytdByPerson.get(a.driver_id) ?? 0);
      return (b.loads + b.expenses) - (a.loads + a.expenses);
    });
  }, [due, roleFilter, qLower, statusFilter, sortBy, ytdByPerson]);

  const filteredStaff = useMemo(() => {
    if (roleFilter === "driver" || roleFilter === "owner") return [];
    return staff.filter((m) => !qLower || nm(m).toLowerCase().includes(qLower));
  }, [staff, roleFilter, qLower]);

  const list = useMemo(() => {
    return (rows ?? []).filter((r) => {
      if (r.status !== t) return false;
      if (roleFilter === "staff" && !r.member_id) return false;
      if ((roleFilter === "driver" || roleFilter === "owner") && r.member_id) return false;
      if (qLower && !(who(r).toLowerCase().includes(qLower) || r.number.toLowerCase().includes(qLower))) return false;
      return true;
    });
  }, [rows, t, roleFilter, qLower]);

  const tabIcon = (k: string) => {
    if (k === "due") return <IconSettlements size={14} />;
    if (k === "draft") return <IconFileText size={14} />;
    if (k === "approved") return <IconCheckCircle size={14} />;
    if (k === "paid") return <IconClock size={14} />;
    return <IconSliders size={14} />;
  };

  return (
    <>
      <div className="head">
        <div>
          <h1>Pay Center</h1>
          <p className="muted">Drivers first, then dispatchers and staff, and what each person is owed from delivered loads.</p>
        </div>
        <div className="acts">
          <div className="seg-bar" role="group" aria-label="Filter by role">
            {([
              ["all", "Everyone"],
              ["driver", "Drivers"],
              ["owner", "Tractor owners"],
              ["staff", "Dispatchers & staff"],
            ] as const).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`seg-btn ${roleFilter === k ? "is-active" : ""}`}
                onClick={() => setRoleFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <a className={`btn ${t === "setup" ? "btn-primary" : ""}`} href="#/settlements?tab=setup">
            <IconSliders size={15} /> Pay setup
          </a>
        </div>
      </div>

      <nav className="chip-tabs" aria-label="Settlement stage">
        {TABS.filter(([k]) => k !== "setup").map(([k, name]) => {
          const cnt = count(k);
          return (
            <a key={k} className={`chip-tab ${t === k ? "is-active" : ""}`} href={`#/settlements?tab=${k}`} aria-current={t === k ? "page" : undefined}>
              {tabIcon(k)}
              <span>{name}</span>
              {cnt > 0 && <span className="chip-tab-cnt">{cnt}</span>}
            </a>
          );
        })}
      </nav>

      {t !== "setup" && (
        <div className="toolbar-card">
          <div className="toolbar-group" style={{ flex: 1 }}>
            <input
              type="search"
              placeholder="Search name or statement…"
              aria-label="Search pay center"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              style={{ minWidth: 200, flex: "1 1 200px", maxWidth: 260 }}
            />
            {t === "due" && (
              <>
                <select aria-label="Status filter" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}>
                  <option value="all">All statuses</option>
                  <option value="actionable">Has unpaid items</option>
                  <option value="draft">Draft open</option>
                  <option value="clean">Up to date</option>
                </select>
                <select aria-label="Sort directory" value={sortBy} onChange={(e) => setSortBy(e.target.value as "pending" | "ytd" | "name")}>
                  <option value="pending">Sort: Pending items</option>
                  <option value="ytd">Sort: Paid YTD</option>
                  <option value="name">Sort: Name</option>
                </select>
              </>
            )}
          </div>

          {t === "due" ? (
            <div className="toolbar-group">
              <input type="date" aria-label="Period start" value={start} onChange={(e) => setStart(e.target.value)} />
              <span className="small muted">to</span>
              <input type="date" aria-label="Period end" value={end} onChange={(e) => setEnd(e.target.value)} />
              <label className="row small" style={{ flexDirection: "row", alignItems: "center", gap: "var(--space-xs)" }}>
                <input type="checkbox" checked={includeFuel} onChange={(e) => setIncludeFuel(e.target.checked)} />
                <span>Include fuel</span>
              </label>
              <button type="button" className="btn small" onClick={loadAll} aria-label="Refresh directory">
                <IconRefresh size={14} />
              </button>
            </div>
          ) : (
            <button type="button" className="btn small" onClick={loadAll}>
              <IconRefresh size={14} /> Refresh
            </button>
          )}
        </div>
      )}

      {err && <p className="note bad" role="alert">{err}</p>}

      {disputes.length > 0 && canEdit && (
        <section className="note warn" role="region" aria-label="Open pay disputes" style={{ display: "grid", gap: "var(--space-xs)" }}>
          <strong>{disputes.length} open driver pay dispute{disputes.length === 1 ? "" : "s"}</strong>
          {disputes.map((d) => (
            <div key={d.id} className="acts" style={{ justifyContent: "space-between", background: "var(--surface)", padding: "var(--space-xs)", borderRadius: "var(--radius-xs)", width: "100%" }}>
              <div>
                <a href={"#/settlement?id=" + d.settlement_id}><strong>{d.settlements?.number ?? "Statement"}</strong></a>
                {" "}({nm(d.drivers ?? null)})
                <div className="small muted">{d.reason}</div>
              </div>
              <div className="acts">
                <input value={resNote[d.id] ?? ""} onChange={(e) => setResNote({ ...resNote, [d.id]: e.target.value })} placeholder="Resolution note (optional)" style={{ minWidth: 180 }} />
                <button type="button" className="btn btn-primary small" disabled={busy} onClick={() => resolveDispute(d.id, "resolved")}>Resolve</button>
                <button type="button" className="btn small" disabled={busy} onClick={() => resolveDispute(d.id, "dismissed")}>Dismiss</button>
              </div>
            </div>
          ))}
        </section>
      )}

      {t === "setup" ? <PaySetup org={org} canEdit={canEdit} say={say} /> : t === "due" ? (
        <section className="card">
          {rows === null ? <div className="skel" /> : !filteredDueDrivers.length && !filteredStaff.length ? (
            <div className="empty">No matching team members. Clear filters or add pay plans under Pay setup.</div>
          ) : (
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Type</th>
                    <th>Status</th>
                    <th className="num">Unpaid loads</th>
                    <th className="num">Unpaid expenses</th>
                    <th>Last paid through</th>
                    <th className="num">Paid YTD</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredDueDrivers.map((d) => {
                    const ytd = ytdByPerson.get(d.driver_id) ?? 0;
                    const pendingCount = d.loads + d.expenses;
                    const pill = !d.has_profile
                      ? <StatusPill tone="bad" label="No pay plan" />
                      : d.open_drafts > 0
                      ? <StatusPill tone="info" label="In review" />
                      : pendingCount > 0
                      ? <StatusPill tone="warn" label="Ready to settle" />
                      : <StatusPill tone="neutral" label="Nothing to settle" />;
                    return (
                      <tr key={d.driver_id}>
                        <td>
                          <div className="row">
                            <span className={`avatar-chip ${pendingCount > 0 ? "avatar-chip--ok" : ""}`} aria-hidden="true">{initialsOf(d.driver_name)}</span>
                            <a href={`#/rec?kind=driver&id=${d.driver_id}`}><strong>{d.driver_name}</strong></a>
                          </div>
                        </td>
                        <td>{EMP[d.employment_type] ?? label(d.employment_type)}</td>
                        <td>{pill}</td>
                        <td className="num">{d.loads}</td>
                        <td className="num">{d.expenses}</td>
                        <td>{d.last_period_end ? fmtShort(d.last_period_end) : "Never"}</td>
                        <td className="num">{money(ytd, true)}</td>
                        <td>
                          {!d.has_profile ? (
                            <a className="btn small" href="#/settlements?tab=setup">Set plan</a>
                          ) : d.open_drafts > 0 ? (
                            <a className="btn small" href="#/settlements?tab=draft">Open drafts</a>
                          ) : canEdit && (
                            <button type="button" className="btn btn-primary small" disabled={busy || pendingCount === 0} onClick={() => buildDriver(d.driver_id)}>
                              Build statement
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {filteredStaff.map((m) => {
                    const inp = staffIn[m.id] ?? { hours: "", days: "" };
                    const ytd = ytdByPerson.get(m.id) ?? 0;
                    const name = nm(m);
                    return (
                      <tr key={m.id}>
                        <td>
                          <div className="row">
                            <span className="avatar-chip" aria-hidden="true">{initialsOf(name)}</span>
                            <strong>{name}</strong>
                          </div>
                        </td>
                        <td>{m.pay_profiles?.name || `${label(m.role ?? "staff")} pay`}</td>
                        <td><StatusPill tone="info" label="Staff pay" /></td>
                        <td colSpan={2}>
                          <div className="row">
                            <input style={{ width: 84 }} inputMode="decimal" placeholder="Hours" aria-label={`Hours for ${name}`} value={inp.hours} onChange={(e) => setStaffIn({ ...staffIn, [m.id]: { ...inp, hours: e.target.value } })} />
                            <input style={{ width: 84 }} inputMode="decimal" placeholder="Days" aria-label={`Days for ${name}`} value={inp.days} onChange={(e) => setStaffIn({ ...staffIn, [m.id]: { ...inp, days: e.target.value } })} />
                          </div>
                        </td>
                        <td className="muted">Hourly or daily</td>
                        <td className="num">{money(ytd, true)}</td>
                        <td>{canEdit && <button type="button" className="btn small" disabled={busy} onClick={() => buildStaff(m.id)}>Build pay</button>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : rows === null ? <div className="skel" /> : !list.length ? (
        <div className="empty">No statements in this stage.</div>
      ) : (
        <section className="card">
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Statement</th>
                  <th>Paid to</th>
                  <th>Period</th>
                  <th className="num">Earned</th>
                  <th className="num">Deductions</th>
                  <th className="num">Net pay</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {list.map((s) => {
                  const payee = who(s);
                  return (
                    <tr key={s.id}>
                      <td><a href={"#/settlement?id=" + s.id}><strong>{s.number}</strong></a></td>
                      <td>
                        <div className="row">
                          <span className="avatar-chip" aria-hidden="true">{initialsOf(payee)}</span>
                          <span>{payee}</span>
                        </div>
                      </td>
                      <td>{fmtShort(s.period_start)} to {fmtShort(s.period_end)}</td>
                      <td className="num">{money(s.gross_cents + s.reimbursement_cents, true)}</td>
                      <td className="num">{money(s.deduction_cents, true)}</td>
                      <td className="num"><strong>{money(s.net_cents, true)}</strong></td>
                      <td><StlStatus s={s.status} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

/* Pay plans (stacked rules), who is on which plan, and recurring deductions. */
function PaySetup({ org, canEdit, say }: { org: string; canEdit: boolean; say: (m: string) => void }) {
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  const [drivers, setDrivers] = useState<Person[]>([]);
  const [members, setMembers] = useState<Person[]>([]);
  const [recs, setRecs] = useState<Rec[]>([]);
  const [err, setErr] = useState("");
  const [pName, setPName] = useState("");
  const [pFor, setPFor] = useState("driver");
  const [rule, setRule] = useState<{ profile: string; kind: string; amt: string; basis: string; min: string; free: string }>({ profile: "", kind: "per_loaded_mile", amt: "", basis: "gross", min: "", free: "" });
  const [rec, setRec] = useState({ driver: "", kind: "insurance", desc: "", amt: "", perMile: "", freq: "weekly", target: "", starts: today() });
  const [starter, setStarter] = useState({ driver: "", pkg: "owner_op_standard" });

  const loadAll = useCallback(async () => {
    const [p, d, m, r] = await Promise.all([
      sb.from("pay_profiles").select("id, name, applies_to, team_split, is_default, pay_rules(id, kind, rate_cents, pct, pct_basis, min_cents, free_units, effective_from, effective_to)").eq("org_id", org).is("archived_at", null).order("name"),
      sb.from("drivers").select("id, first_name, last_name, pay_profile_id, employment_type, paid_outside_payroll").eq("org_id", org).is("archived_at", null).is("termination_date", null).order("first_name"),
      sb.from("members").select("id, first_name, last_name, pay_profile_id, role").eq("org_id", org).is("archived_at", null).order("first_name"),
      sb.from("recurring_items").select("id, driver_id, kind, direction, description, amount_cents, per_mile_cents, frequency, balance_target_cents, balance_cents, starts_on, ends_on, active").eq("org_id", org).order("starts_on", { ascending: false }),
    ]);
    const e = p.error ?? d.error ?? m.error ?? r.error;
    if (e) return setErr("Pay setup could not be loaded. " + e.message);
    setErr("");
    setProfiles(p.data as unknown as Profile[]);
    setDrivers((d.data ?? []) as Person[]);
    setMembers((m.data ?? []) as Person[]);
    setRecs((r.data ?? []) as Rec[]);
  }, [org]);
  useEffect(() => { loadAll(); }, [loadAll]);

  const run = async (p: PromiseLike<{ error: { message: string } | null }>, ok: string) => {
    const { error } = await p;
    if (error) return setErr(error.message);
    say(ok);
    loadAll();
  };

  const addProfile = () => {
    if (!pName.trim()) return setErr("Give the pay plan a name, like \"Company 60¢/mile\".");
    run(sb.from("pay_profiles").insert({ org_id: org, name: pName.trim(), applies_to: pFor, team_split: pFor === "driver" ? 0.5 : null }), "Pay plan added. Now add its rules.");
    setPName("");
  };
  const addRule = () => {
    if (!rule.profile) return;
    const v = parseFloat(rule.amt.replace(/[$,%\s]/g, ""));
    if (!isFinite(v) || v <= 0) return setErr("Enter the rate.");
    const pct = isPct(rule.kind);
    run(sb.from("pay_rules").insert({
      org_id: org, pay_profile_id: rule.profile, kind: rule.kind,
      rate_cents: pct ? null : Math.round(v * 10000) / 100, pct: pct ? v / 100 : null,
      pct_basis: rule.kind === "revenue_pct" || rule.kind === "commission_pct" ? rule.basis : null,
      min_cents: rule.min ? cents(rule.min) : null, free_units: rule.free ? parseFloat(rule.free) : null,
    }), "Rule added.");
    setRule({ ...rule, amt: "", min: "", free: "" });
  };
  const addRec = () => {
    if (!rec.driver) return setErr("Pick a driver for the deduction.");
    const pm = rec.perMile ? Math.round(parseFloat(rec.perMile) * 10000) / 100 : null;
    if (cents(rec.amt) <= 0 && (!pm || pm <= 0)) return setErr("Enter a fixed amount or a per-mile rate.");
    run(sb.from("recurring_items").insert({
      org_id: org, driver_id: rec.driver, kind: rec.kind, direction: "deduction", description: rec.desc.trim() || label(rec.kind),
      amount_cents: cents(rec.amt) || 0, per_mile_cents: pm, frequency: rec.freq, balance_target_cents: rec.target ? cents(rec.target) : null, starts_on: rec.starts,
    }), "Recurring deduction added. It will come off each statement.");
    setRec({ ...rec, desc: "", amt: "", perMile: "", target: "" });
  };
  const seedStarter = () => {
    if (!starter.driver) return setErr("Pick a driver for the starter deduction package.");
    run(sb.rpc("seed_starter_deductions", { p_org: org, p_driver: starter.driver, p_package: starter.pkg }), "Starter deductions added.");
  };
  const rate = (r: Rule) => (r.pct != null ? `${(Number(r.pct) * 100).toFixed(2).replace(/\.?0+$/, "")}%${r.pct_basis ? " of " + (r.pct_basis === "linehaul" ? "linehaul" : "gross") : ""}` : `$${(Number(r.rate_cents) / 100).toFixed(Number(r.rate_cents) % 1 ? 4 : 2)}`);
  const dname = (id: string | null) => nm(drivers.find((d) => d.id === id) ?? null);

  if (profiles === null) return err ? <p className="note note-bad" role="alert">{err}</p> : <p className="skel">Loading</p>;
  return (
    <>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <section className="card">
        <h2>Pay plans</h2>
        <p className="small muted">A plan stacks rules: for example 60¢ per loaded mile + 40¢ per empty mile + $50 per extra stop. Owner-operators usually get a % of revenue; office staff use Hourly or Daily rules.</p>
        {!profiles.length && <p className="empty">No pay plans yet.</p>}
        {profiles.map((p) => (
          <div key={p.id} className="note" style={{ display: "flex", flexDirection: "column", alignItems: "stretch", gap: "var(--space-xs)" }}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h3>{p.name} <span className="small muted">({p.applies_to === "dispatcher" ? "Dispatchers & staff" : p.applies_to === "owner" ? "Truck owners" : "Drivers"}{p.team_split != null ? `, team split ${Math.round(p.team_split * 100)}%` : ""})</span></h3>
              {canEdit && <button type="button" className="link small" onClick={() => run(sb.from("pay_profiles").update({ archived_at: new Date().toISOString() }).eq("id", p.id), "Pay plan archived.")}>Archive</button>}
            </div>
            {p.pay_rules.length ? (
              <ul>
                {p.pay_rules.filter((r) => !r.effective_to || r.effective_to >= today()).map((r) => (
                  <li key={r.id}>
                    {ruleName(r.kind)}: <b>{rate(r)}</b>
                    {r.min_cents ? `, minimum ${money(r.min_cents, true)}` : ""}{r.free_units ? `, first ${r.free_units} free` : ""}
                    <span className="small muted">, since {fmtShort(r.effective_from)}</span>
                    {canEdit && <> <button type="button" className="link small" onClick={() => run(sb.from("pay_rules").update({ effective_to: addDays(today(), -1) }).eq("id", r.id), "Rule ended. Past statements keep it.")}>End rule</button></>}
                  </li>
                ))}
              </ul>
            ) : <p className="small muted">! No rules yet. This plan pays nothing until you add one.</p>}
            {canEdit && rule.profile === p.id ? (
              <div className="form-grid">
                <label className="field">Rule<select value={rule.kind} onChange={(e) => setRule({ ...rule, kind: e.target.value })}>{RULE_KINDS.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select></label>
                <label className="field">{isPct(rule.kind) ? "Percent" : "Rate ($)"}<input inputMode="decimal" value={rule.amt} placeholder={isPct(rule.kind) ? "88" : "0.60"} onChange={(e) => setRule({ ...rule, amt: e.target.value })} /></label>
                {(rule.kind === "revenue_pct" || rule.kind === "commission_pct") && (
                  <label className="field">Of<select value={rule.basis} onChange={(e) => setRule({ ...rule, basis: e.target.value })}><option value="gross">Gross (linehaul + fuel + extras)</option><option value="linehaul">Linehaul only</option></select></label>
                )}
                <label className="field">Minimum per load ($)<input inputMode="decimal" value={rule.min} onChange={(e) => setRule({ ...rule, min: e.target.value })} /></label>
                {["per_stop", "detention_hourly"].includes(rule.kind) && <label className="field">Free {rule.kind === "per_stop" ? "stops" : "hours"}<input inputMode="decimal" value={rule.free} onChange={(e) => setRule({ ...rule, free: e.target.value })} /></label>}
                <div className="acts"><button type="button" className="btn btn-primary" onClick={addRule}>Add rule</button><button type="button" className="btn" onClick={() => setRule({ ...rule, profile: "" })}>Done</button></div>
              </div>
            ) : canEdit && <button type="button" className="btn" onClick={() => setRule({ ...rule, profile: p.id, kind: p.applies_to === "dispatcher" ? "commission_pct" : p.applies_to === "owner" ? "revenue_pct" : "per_loaded_mile" })}>Add a rule</button>}
          </div>
        ))}
        {canEdit && (
          <div className="form-grid" style={{ marginTop: 12 }}>
            <label className="field">New plan name<input value={pName} placeholder="Company 60¢/mile" onChange={(e) => setPName(e.target.value)} /></label>
            <label className="field">For<select value={pFor} onChange={(e) => setPFor(e.target.value)}><option value="driver">Drivers</option><option value="owner">Truck owners</option><option value="dispatcher">Dispatchers & Office staff</option></select></label>
            <div className="acts"><button type="button" className="btn" onClick={addProfile}>Add pay plan</button></div>
          </div>
        )}
      </section>

      <section className="card">
        <h2>Who is on which plan</h2>
        <div className="scroll">
          <table className="tbl stack">
            <thead><tr><th>Name</th><th>Type</th><th>Pay plan</th><th>Outside payroll</th></tr></thead>
            <tbody>
              {drivers.map((d) => (
                <tr key={"d" + d.id}>
                  <td data-l="Name">{nm(d)}</td>
                  <td data-l="Type">{EMP[d.employment_type ?? ""] ?? "Driver"}</td>
                  <td data-l="Pay plan">
                    <select aria-label={"Pay plan for " + nm(d)} disabled={!canEdit} value={d.pay_profile_id ?? ""} onChange={(e) => run(sb.from("drivers").update({ pay_profile_id: e.target.value || null }).eq("id", d.id), "Pay plan set.")}>
                      <option value="">! None</option>
                      {profiles.filter((p) => p.applies_to !== "dispatcher").map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </td>
                  <td data-l="Outside payroll">
                    <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <input type="checkbox" disabled={!canEdit} checked={!!d.paid_outside_payroll} onChange={(e) => run(sb.from("drivers").update({ paid_outside_payroll: e.target.checked }).eq("id", d.id), e.target.checked ? "Marked paid outside payroll." : "Included in payroll.")} />
                      {d.paid_outside_payroll ? "Yes" : "No"}
                    </label>
                  </td>
                </tr>
              ))}
              {members.map((m) => (
                <tr key={"m" + m.id}>
                  <td data-l="Name">{nm(m)}</td>
                  <td data-l="Type">{label(m.role ?? "staff")}</td>
                  <td data-l="Pay plan">
                    <select aria-label={"Pay plan for " + nm(m)} disabled={!canEdit} value={m.pay_profile_id ?? ""} onChange={(e) => run(sb.from("members").update({ pay_profile_id: e.target.value || null }).eq("id", m.id), "Staff pay plan set.")}>
                      <option value="">None</option>
                      {profiles.filter((p) => p.applies_to === "dispatcher").map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </td>
                  <td className="muted small">None</td>
                </tr>
              ))}
              {!drivers.length && <tr><td colSpan={4} className="empty">No active drivers.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h2>Recurring deductions</h2>
        <p className="small muted">Taken off every statement: flat weekly amounts or per-mile maintenance reserves. Set a target to stop once it's paid off.</p>
        {recs.length ? (
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>Driver</th><th>What</th><th className="num">Each time</th><th>How often</th><th className="num">Taken so far</th><th>Status</th><th></th></tr></thead>
              <tbody>
                {recs.map((r) => (
                  <tr key={r.id}>
                    <td data-l="Driver">{dname(r.driver_id)}</td>
                    <td data-l="What">{r.description || label(r.kind)}</td>
                    <td data-l="Each time" className="num">
                      {Number(r.per_mile_cents) > 0 ? `$${(Number(r.per_mile_cents) / 100).toFixed(2)}/mi` : ""}
                      {Number(r.per_mile_cents) > 0 && Number(r.amount_cents) > 0 ? " + " : ""}
                      {Number(r.amount_cents) > 0 || !Number(r.per_mile_cents) ? money(r.amount_cents, true) : ""}
                    </td>
                    <td data-l="How often">{FREQ.find(([v]) => v === r.frequency)?.[1] ?? r.frequency}</td>
                    <td data-l="Taken so far" className="num">{money(r.balance_cents, true)}{r.balance_target_cents ? ` of ${money(r.balance_target_cents, true)}` : ""}</td>
                    <td data-l="Status">{r.active ? <span className="small" style={{ color: "var(--money-in)", fontWeight: 600 }}>✓ Active</span> : <span className="small muted">⊘ Stopped</span>}</td>
                    <td>{canEdit && <button type="button" className="link small" onClick={() => run(sb.from("recurring_items").update({ active: !r.active }).eq("id", r.id), r.active ? "Deduction stopped." : "Deduction restarted.")}>{r.active ? "Stop" : "Restart"}</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="empty">No recurring deductions.</p>}
        {canEdit && (
          <>
            <div className="form-grid" style={{ marginTop: 12 }}>
              <label className="field">Driver<select value={rec.driver} onChange={(e) => setRec({ ...rec, driver: e.target.value })}><option value="">Pick a driver</option>{drivers.map((d) => <option key={d.id} value={d.id}>{nm(d)}</option>)}</select></label>
              <label className="field">Kind<select value={rec.kind} onChange={(e) => setRec({ ...rec, kind: e.target.value })}>{DED_KINDS.map((k) => <option key={k} value={k}>{label(k)}</option>)}</select></label>
              <label className="field">Description<input value={rec.desc} placeholder={label(rec.kind)} onChange={(e) => setRec({ ...rec, desc: e.target.value })} /></label>
              <label className="field">Flat amount ($)<input inputMode="decimal" placeholder="95.00" value={rec.amt} onChange={(e) => setRec({ ...rec, amt: e.target.value })} /></label>
              <label className="field">Per mile ($/mi, optional)<input inputMode="decimal" placeholder="0.08" value={rec.perMile} onChange={(e) => setRec({ ...rec, perMile: e.target.value })} /></label>
              <label className="field">How often<select value={rec.freq} onChange={(e) => setRec({ ...rec, freq: e.target.value })}>{FREQ.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select></label>
              <label className="field">Stop after total ($, optional)<input inputMode="decimal" value={rec.target} onChange={(e) => setRec({ ...rec, target: e.target.value })} /></label>
              <label className="field">Starts<input type="date" value={rec.starts} onChange={(e) => setRec({ ...rec, starts: e.target.value })} /></label>
              <div className="acts"><button type="button" className="btn" onClick={addRec}>Add deduction</button></div>
            </div>
            <div className="form-grid" style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--color-rule)" }}>
              <label className="field">Quick starter package: Driver
                <select value={starter.driver} onChange={(e) => setStarter({ ...starter, driver: e.target.value })}><option value="">Pick a driver</option>{drivers.map((d) => <option key={d.id} value={d.id}>{nm(d)}</option>)}</select>
              </label>
              <label className="field">Package
                <select value={starter.pkg} onChange={(e) => setStarter({ ...starter, pkg: e.target.value })}>
                  <option value="owner_op_standard">Owner-Op standard (Escrow $100, Ins $95, ELD $35, Maint $0.08/mi)</option>
                  <option value="company_driver_standard">Company driver standard (Occ. Accident $35/wk)</option>
                </select>
              </label>
              <div className="acts"><button type="button" className="btn" onClick={seedStarter}>Seed starter deductions</button></div>
            </div>
          </>
        )}
      </section>
    </>
  );
}

/* One statement: printable, with the math on every line. Draft = editable; approved = frozen. */
export function SettlementDetail({ org, id, canEdit, say }: { org: string; id: string; canEdit: boolean; say: (m: string) => void }) {
  const [s, setS] = useState<(Stl & { notes: string | null; internal_notes: string | null; supersedes_id: string | null; replaces_id: string | null; payment_method: string | null; payment_ref: string | null }) | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [disputes, setDisputes] = useState<DisputeRow[]>([]);
  const [resNotes, setResNotes] = useState<Record<string, string>>({});
  const [co, setCo] = useState<{ name: string; legal_name: string | null; mc_number: string | null; dot_number: string | null; phone: string | null; email: string | null } | null>(null);
  const [newer, setNewer] = useState<{ id: string; number: string } | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [add, setAdd] = useState({ dir: "deduction", desc: "", amt: "", kind: "other" });
  const [pay, setPay] = useState({ method: "ach", ref: "", on: today() });
  const [voiding, setVoiding] = useState(false);
  const [reason, setReason] = useState("");
  const [dispute, setDispute] = useState<{ id: string; note: string } | null>(null);

  const loadAll = useCallback(async () => {
    const [h, l, o, n, dp] = await Promise.all([
      sb.from("settlements").select("id, number, status, period_start, period_end, driver_id, member_id, gross_cents, reimbursement_cents, deduction_cents, net_cents, paid_at, approved_at, notes, internal_notes, supersedes_id, replaces_id, payment_method, payment_ref, drivers(first_name, last_name), members!settlements_member_id_fkey(first_name, last_name)").eq("id", id).single(),
      sb.from("settlement_lines").select("id, direction, description, load_id, deduction_kind, quantity, unit_rate_cents, amount_cents, calc_trace, disputed, dispute_note, recurring_item_id, loads(load_number)").eq("settlement_id", id).order("direction").order("description"),
      sb.from("organizations").select("name, legal_name, mc_number, dot_number, phone, email").eq("id", org).single(),
      sb.from("settlements").select("id, number").or(`supersedes_id.eq.${id},replaces_id.eq.${id}`).maybeSingle(),
      sb.from("settlement_disputes").select("*").eq("settlement_id", id).order("created_at", { ascending: false }),
    ]);
    const e = h.error ?? l.error ?? o.error ?? n.error;
    if (e) return setErr("The statement could not be loaded. " + e.message);
    setErr("");
    setS(h.data as never);
    setLines(l.data as unknown as Line[]);
    setCo(o.data as never);
    setNewer(n.data as never);
    if (!dp.error && dp.data) setDisputes(dp.data as DisputeRow[]);
  }, [id, org]);
  useEffect(() => { loadAll(); }, [loadAll]);

  const run = async (p: PromiseLike<{ data?: unknown; error: { message: string } | null }>, ok: string, fail: string, after?: (d: unknown) => void) => {
    setBusy(true);
    const { data, error } = await p;
    setBusy(false);
    if (error) return setErr(fail + " " + error.message);
    say(ok);
    if (after) after(data); else loadAll();
  };

  if (!s) return err ? <p className="note note-bad" role="alert">{err}</p> : <p className="skel">Loading</p>;
  const draft = s.status === "draft";
  const sec = (dir: string) => lines.filter((x) => x.direction === dir);
  const SECTIONS: [string, string, number][] = [["earning", "Earnings", s.gross_cents], ["reimbursement", "Reimbursements", s.reimbursement_cents], ["deduction", "Deductions", s.deduction_cents]];
  const disputed = lines.filter((x) => x.disputed).length;
  const oldRef = s.replaces_id || s.supersedes_id;

  return (
    <>
      <div className="head noprint">
        <div><h1>Statement {s.number}</h1><p className="muted"><StlStatus s={s.status} /> · {who(s)} · {fmtShort(s.period_start)} to {fmtShort(s.period_end)}</p></div>
        <div className="acts">
          <a className="btn" href={"#/settlements?tab=" + (s.status === "void" ? "void" : s.status)}>Back</a>
          <button type="button" className="btn" onClick={() => window.print()}>Print / PDF</button>
        </div>
      </div>
      {err && <p className="note note-bad noprint" role="alert">{err}</p>}
      {newer && <p className="note note-warn noprint">⊘ This statement was replaced by <a className="link" href={"#/settlement?id=" + newer.id}>{newer.number}</a>.</p>}
      {oldRef && <p className="note noprint">This statement replaces an earlier one. <a className="link" href={"#/settlement?id=" + oldRef}>See the old one</a>.</p>}
      {disputed > 0 && <p className="note note-warn noprint">! {disputed} line{disputed > 1 ? "s" : ""} disputed. Settle {disputed > 1 ? "them" : "it"} before approving.</p>}
      {disputes.filter((d) => d.status === "open").map((d) => (
        <div key={d.id} className="note note-warn noprint" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span><b>Driver dispute:</b> “{d.reason}”</span>
          {canEdit && (
            <span className="acts">
              <input value={resNotes[d.id] ?? ""} onChange={(e) => setResNotes({ ...resNotes, [d.id]: e.target.value })} placeholder="Resolution note" />
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(sb.rpc("resolve_settlement_dispute", { p_id: d.id, p_status: "resolved", p_note: resNotes[d.id] || null }), "Dispute resolved.", "Could not resolve dispute.")}>Resolve</button>
              <button type="button" className="btn" disabled={busy} onClick={() => run(sb.rpc("resolve_settlement_dispute", { p_id: d.id, p_status: "dismissed", p_note: resNotes[d.id] || null }), "Dispute dismissed.", "Could not dismiss dispute.")}>Dismiss</button>
            </span>
          )}
        </div>
      ))}

      <article className="card inv-sheet">
        <div className="inv-top">
          <div className="inv-co">
            <b>{co?.legal_name || co?.name}</b>
            {co?.mc_number && <div className="small">MC {co.mc_number}{co.dot_number ? ` · DOT ${co.dot_number}` : ""}</div>}
            {(co?.phone || co?.email) && <div className="small">{[co?.phone, co?.email].filter(Boolean).join(" · ")}</div>}
          </div>
          <div className="inv-meta">
            <div className="inv-title">Settlement statement</div>
            <div>No. <b>{s.number}</b></div>
            <div>Period {fmtShort(s.period_start)} – {fmtShort(s.period_end)}</div>
            {s.paid_at && <div>Paid {fmtShort(s.paid_at.slice(0, 10))}{s.payment_method ? ` by ${METHODS.find(([v]) => v === s.payment_method)?.[1] ?? s.payment_method}` : ""}{s.payment_ref ? ` · ${s.payment_ref}` : ""}</div>}
          </div>
        </div>
        <div className="inv-parties"><div><span className="small muted">Pay to</span><div><b>{who(s)}</b></div></div></div>

        {SECTIONS.map(([dir, title, total]) => (
          <section key={dir}>
            <h3>{title}</h3>
            {sec(dir).length ? (
              <table className="tbl">
                <thead><tr><th>What</th><th>How it's figured</th><th className="num">Amount</th>{(draft || s.status === "approved") && canEdit && <th className="noprint"></th>}</tr></thead>
                <tbody>
                  {sec(dir).map((x) => (
                    <tr key={x.id}>
                      <td>
                        {x.description}{x.loads ? <> · <a className="link" href={"#/load?id=" + x.load_id}>{x.loads.load_number}</a></> : null}
                        {x.disputed && <div className="small" style={{ color: "var(--warn-ink)", fontWeight: 600 }}>! Disputed{x.dispute_note ? `: ${x.dispute_note}` : ""}</div>}
                      </td>
                      <td className="small muted">{x.calc_trace?.text ?? (x.deduction_kind ? label(x.deduction_kind) : "")}</td>
                      <td className="num">{dir === "deduction" ? "−" : ""}{money(x.amount_cents, true)}</td>
                      {(draft || s.status === "approved") && canEdit && (
                        <td className="noprint" style={{ whiteSpace: "nowrap" }}>
                          {draft && <button type="button" className="link small" disabled={busy} onClick={() => run(sb.rpc("set_line_dispute", { p_line: x.id, p_disputed: !x.disputed, p_note: null }), x.disputed ? "Dispute cleared." : "Line marked disputed.", "Could not change the dispute.")}>{x.disputed ? "Clear dispute" : "Dispute"}</button>}
                          {draft && !x.disputed && <> <button type="button" className="link small" onClick={() => setDispute({ id: x.id, note: x.dispute_note ?? "" })}>Note</button></>}
                          {draft && <> <button type="button" className="link small" disabled={busy} onClick={() => run(sb.rpc("remove_settlement_line", { p_line: x.id }), "Line removed.", "The line was not removed.")}>Remove</button></>}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr><td colSpan={2}><b>Total {title.toLowerCase()}</b></td><td className="num"><b>{dir === "deduction" ? "−" : ""}{money(total, true)}</b></td></tr></tfoot>
              </table>
            ) : <p className="small muted">None.</p>}
          </section>
        ))}

        <table className="tbl" style={{ marginTop: 16 }}>
          <tbody><tr><td><b>Net pay</b></td><td className="num" style={{ fontSize: "1.25em", color: s.net_cents < 0 ? "var(--money-out)" : undefined }}><b>{money(s.net_cents, true)}</b></td></tr></tbody>
        </table>
        {s.net_cents < 0 && <p className="small" style={{ color: "var(--money-out)" }}>✗ Deductions are more than earnings. The difference carries as money the driver owes.</p>}
        {s.notes && <p className="small">{s.notes}</p>}
      </article>

      {dispute && (
        <section className="card noprint">
          <label className="field">Why is this line disputed?<input value={dispute.note} onChange={(e) => setDispute({ ...dispute, note: e.target.value })} /></label>
          <div className="acts">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(sb.rpc("set_line_dispute", { p_line: dispute.id, p_disputed: true, p_note: dispute.note || null }), "Dispute saved.", "The dispute was not saved.", () => { setDispute(null); loadAll(); })}>Save dispute</button>
            <button type="button" className="btn" onClick={() => setDispute(null)}>Cancel</button>
          </div>
        </section>
      )}

      {canEdit && draft && (
        <section className="card noprint">
          <h2>Add a line</h2>
          <div className="form-grid">
            <label className="field">Type<select value={add.dir} onChange={(e) => setAdd({ ...add, dir: e.target.value })}><option value="earning">Earning (bonus, extra pay)</option><option value="reimbursement">Reimbursement (paid back)</option><option value="deduction">Deduction (taken off)</option></select></label>
            {add.dir === "deduction" && <label className="field">Kind<select value={add.kind} onChange={(e) => setAdd({ ...add, kind: e.target.value })}>{DED_KINDS.map((k) => <option key={k} value={k}>{label(k)}</option>)}</select></label>}
            <label className="field">Description<input value={add.desc} onChange={(e) => setAdd({ ...add, desc: e.target.value })} /></label>
            <label className="field">Amount ($)<input inputMode="decimal" value={add.amt} onChange={(e) => setAdd({ ...add, amt: e.target.value })} /></label>
            <div className="acts">
              <button type="button" className="btn" disabled={busy} onClick={() => {
                if (!add.desc.trim() || cents(add.amt) <= 0) return setErr("Enter what the line is for and an amount.");
                run(sb.rpc("add_settlement_line", { p_settlement: id, p_direction: add.dir, p_description: add.desc.trim(), p_amount_cents: cents(add.amt), p_kind: add.dir === "deduction" ? add.kind : null }),
                  "Line added.", "The line was not added.", () => { setAdd({ ...add, desc: "", amt: "" }); loadAll(); });
              }}>Add line</button>
            </div>
          </div>
        </section>
      )}

      {canEdit && s.status !== "void" && (
        <section className="card noprint">
          {draft && (
            <div className="acts">
              <button type="button" className="btn btn-primary" disabled={busy || disputed > 0} onClick={() => run(sb.rpc("approve_settlement", { p_id: id }), "Statement approved. It is now locked.", "The statement was not approved.")}>Approve statement</button>
              <button type="button" className="btn" disabled={busy} onClick={() => run(sb.rpc("delete_settlement", { p_id: id }), "Draft deleted. Its loads are free to pay again.", "The draft was not deleted.", () => { location.hash = "#/settlements?tab=due"; })}>Delete draft</button>
            </div>
          )}
          {s.status === "approved" && (
            <>
              <h2>Mark paid</h2>
              <div className="form-grid">
                <label className="field">Paid by<select value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>{METHODS.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select></label>
                <label className="field">Reference (check no., ACH trace)<input value={pay.ref} onChange={(e) => setPay({ ...pay, ref: e.target.value })} /></label>
                <label className="field">Paid on<input type="date" value={pay.on} onChange={(e) => setPay({ ...pay, on: e.target.value })} /></label>
                <div className="acts"><button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(sb.rpc("pay_settlement", { p_id: id, p_method: pay.method, p_ref: pay.ref || null, p_paid_on: pay.on }), "Marked paid.", "Could not mark it paid.")}>Mark paid</button></div>
              </div>
            </>
          )}
          {!draft && (voiding ? (
            <div className="note note-warn" role="alert">
              <p><b>Void {s.number}?</b> Approved statements can't be edited. Voiding frees its loads and deductions. Reissue builds a fresh draft for the same period you can fix.</p>
              <label className="field">Reason<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
              <div className="acts">
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(sb.rpc("void_settlement", { p_id: id, p_reissue: true, p_reason: reason || null }), "Voided. Fix the new draft, then approve it.", "The statement was not voided.", (d) => { setVoiding(false); location.hash = "#/settlement?id=" + d; })}>Void and reissue</button>
                <button type="button" className="btn" disabled={busy} onClick={() => run(sb.rpc("void_settlement", { p_id: id, p_reissue: false, p_reason: reason || null }), "Statement voided.", "The statement was not voided.", () => { setVoiding(false); loadAll(); })}>Void only</button>
                <button type="button" className="btn" onClick={() => setVoiding(false)}>Keep it</button>
              </div>
            </div>
          ) : <button type="button" className="link small" onClick={() => setVoiding(true)}>Void this statement</button>)}
        </section>
      )}
      {s.internal_notes && <p className="small muted noprint">Office note: {s.internal_notes}</p>}
    </>
  );
}
