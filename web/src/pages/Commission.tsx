import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { fmtShort, money } from "../lib/format";
import { IconMoney, StatusPill } from "../components/Icons";

type CommLine = {
  id: string;
  description: string;
  amount_cents: number;
  direction: string;
  load_number: string | null;
  note: string | null;
};

type CommStmt = {
  id: string;
  number: string;
  status: string;
  period_start: string;
  period_end: string;
  gross_cents: number;
  deduction_cents: number;
  net_cents: number;
  paid_at: string | null;
  lines: CommLine[];
};

type PendingLoad = {
  load_id: string;
  load_number: string;
  status: string;
  earned_on: string | null;
  estimated_commission_cents: number;
};

type CommData = {
  member_id: string;
  role: string;
  has_pay_profile: boolean;
  rules: { kind: string; pct: number | null; rate_cents: number | null; basis: string | null }[];
  statements: CommStmt[];
  pending_loads: PendingLoad[];
};

export default function MyCommission({ org }: { org: string }) {
  const [data, setData] = useState<CommData | null>(null);
  const [err, setErr] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await sb.rpc("dispatcher_my_commission", { p_org: org });
    if (res.error) return setErr(res.error.message);
    setErr("");
    setData(res.data as CommData);
  }, [org]);

  useEffect(() => { load(); }, [load]);

  const paidYtd = (data?.statements ?? [])
    .filter((s) => s.status === "paid")
    .reduce((a, s) => a + Number(s.net_cents ?? 0), 0);
  const approvedOpen = (data?.statements ?? [])
    .filter((s) => s.status === "approved")
    .reduce((a, s) => a + Number(s.net_cents ?? 0), 0);
  const estPending = (data?.pending_loads ?? [])
    .reduce((a, l) => a + Number(l.estimated_commission_cents ?? 0), 0);

  return (
    <div className="page-stack">
      <div className="head">
        <div>
          <h1>My Commission</h1>
          <p className="muted">Only your own dispatched load commissions and personal statements.</p>
        </div>
      </div>

      {err && <p className="note bad" role="alert">{err}</p>}

      {data && !data.has_pay_profile && (
        <div className="note warn">
          No commission profile has been assigned to your login yet. Ask your company owner or admin to set your pay terms under Team.
        </div>
      )}

      <section className="kpi-spark-grid" aria-label="My commission totals">
        <div className="kpi-spark-card">
          <div className="kpi-spark-head">
            <span className="kpi-spark-title">Estimated unsettled</span>
            <IconMoney size={15} />
          </div>
          <strong className="kpi-spark-val">{money(estPending, true)}</strong>
          <span className="kpi-spark-sub">{data?.pending_loads.length ?? 0} load(s) not yet settled</span>
        </div>
        <div className="kpi-spark-card">
          <div className="kpi-spark-head">
            <span className="kpi-spark-title">Approved / pending pay</span>
          </div>
          <strong className="kpi-spark-val">{money(approvedOpen, true)}</strong>
          <span className="kpi-spark-sub">Ready for payroll release</span>
        </div>
        <div className="kpi-spark-card">
          <div className="kpi-spark-head">
            <span className="kpi-spark-title">Paid statements</span>
          </div>
          <strong className="kpi-spark-val">{money(paidYtd, true)}</strong>
          <span className="kpi-spark-sub">{(data?.statements ?? []).filter((s) => s.status === "paid").length} statement(s) paid</span>
        </div>
      </section>

      {data && data.rules.length > 0 && (
        <section className="card">
          <h2>Your commission terms</h2>
          <div className="acts" style={{ flexWrap: "wrap", gap: 8 }}>
            {data.rules.map((r, i) => (
              <span key={i} className="badge">
                {r.kind.replace(/_/g, " ")}:{" "}
                {r.pct != null ? `${(Number(r.pct) * 100).toFixed(1)}%` : money(Number(r.rate_cents ?? 0), true)}
              </span>
            ))}
          </div>
        </section>
      )}

      <section className="card">
        <div className="card-h">
          <h2>Commission statements</h2>
        </div>
        {!data ? (
          <div className="skel" style={{ height: 120 }} />
        ) : !data.statements.length ? (
          <p className="muted">No commission statements yet. Settled periods appear here once approved.</p>
        ) : (
          <div className="page-stack">
            {data.statements.map((st) => {
              const exp = openId === st.id;
              return (
                <div key={st.id} style={{ border: "1px solid var(--color-rule)", borderRadius: 10, padding: 12 }}>
                  <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong>{st.number}</strong>{" "}
                      <StatusPill
                        tone={st.status === "paid" ? "ok" : st.status === "approved" ? "info" : "warn"}
                        label={st.status}
                      />
                      <div className="small muted">{fmtShort(st.period_start)} – {fmtShort(st.period_end)}</div>
                    </div>
                    <div className="acts">
                      <strong>{money(st.net_cents, true)}</strong>
                      <button type="button" className="btn small" onClick={() => setOpenId(exp ? null : st.id)}>
                        {exp ? "Hide breakdown" : "Show lines"}
                      </button>
                    </div>
                  </div>
                  {exp && (
                    <table className="tbl" style={{ marginTop: 10 }}>
                      <thead><tr><th>Description</th><th>Load</th><th className="num">Amount</th></tr></thead>
                      <tbody>
                        {st.lines.map((ln) => (
                          <tr key={ln.id}>
                            <td>{ln.description}</td>
                            <td>{ln.load_number || "—"}</td>
                            <td className="num"><strong>{ln.direction === "deduction" ? "−" : ""}{money(Math.abs(ln.amount_cents), true)}</strong></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-h">
          <h2>Unsettled loads credited to you</h2>
        </div>
        {!data ? (
          <div className="skel" style={{ height: 120 }} />
        ) : !data.pending_loads.length ? (
          <p className="muted">All dispatched loads have already been settled.</p>
        ) : (
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>Load</th><th>Status</th><th>Delivered / Earned</th><th className="num">Est. commission</th></tr></thead>
              <tbody>
                {data.pending_loads.map((l) => (
                  <tr key={l.load_id}>
                    <td data-l="Load"><a href={`#/load?id=${l.load_id}`}><strong>{l.load_number}</strong></a></td>
                    <td data-l="Status"><StatusPill tone="info" label={l.status.replace(/_/g, " ")} /></td>
                    <td data-l="Earned">{l.earned_on ? fmtShort(l.earned_on) : "In progress"}</td>
                    <td data-l="Commission" className="num"><strong>{money(l.estimated_commission_cents, true)}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
