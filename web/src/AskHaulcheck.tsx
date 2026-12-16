import { useEffect, useRef, useState } from "react";
import { sb } from "./supabase";
import { fmtMoney } from "./lib/format";

type Link = { label: string; route: string };
export type CopilotAction = {
  kind: "navigate" | "create_load_draft" | "assign_driver_draft" | "send_email_draft" | "evaluate_load";
  label: string;
  summary: string;
  route: string | null;
  payload: Record<string, any>;
};
type Turn = { role: "user" | "assistant"; text: string; links?: Link[]; actions?: CopilotAction[] };

type Props = {
  org: string;
  page: string;
  entityId?: string | null;
  initialPrompt?: string;
  onClose: () => void;
  say: (msg: string) => void;
};

const STARTERS_BY_PAGE: Record<string, string[]> = {
  ops: [
    "Give me today's operational priorities",
    "Who is available for a new pickup right now?",
    "Stage a payment reminder for our oldest overdue invoice",
  ],
  dispatch: [
    "Which driver has zero conflicts for an immediate dispatch?",
    "Check $2,400 for 610 mi Chicago, IL to Atlanta, GA",
  ],
  invoices: [
    "Stage a reminder email for the oldest overdue invoice",
    "Which delivered loads are ready to bill?",
  ],
  loads: [
    "Evaluate $2,150 for 520 mi Indianapolis, IN to Memphis, TN",
    "Draft a load Chicago, IL to Nashville, TN for $1,850 470 mi",
  ],
};

export default function AskHaulcheck({ org, page, entityId, initialPrompt, onClose, say }: Props) {
  const [q, setQ] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [doneActions, setDoneActions] = useState<Record<string, string>>({});
  const input = useRef<HTMLInputElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const sentInitial = useRef<string | undefined>(undefined);

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { tail.current?.scrollIntoView({ behavior: "smooth" }); }, [turns, busy]);

  async function ask(text: string) {
    const clean = text.trim();
    if (!clean || busy) return;
    const history = turns.slice(-6).map((t) => ({ role: t.role, text: t.text }));
    setTurns((t) => [...t, { role: "user", text: clean }]);
    setQ(""); setBusy(true); setErr("");

    const { data, error } = await sb.functions.invoke("ask-haulcheck", {
      body: { org_id: org, question: clean, page, entity_id: entityId || null, history },
    });
    setBusy(false);
    if (error || !data?.answer) {
      setErr(error?.message || "Co-Pilot is unavailable right now.");
      return;
    }
    setTurns((t) => [...t, {
      role: "assistant",
      text: data.answer,
      links: data.links ?? [],
      actions: data.actions ?? [],
    }]);
  }

  useEffect(() => {
    if (initialPrompt && sentInitial.current !== initialPrompt) {
      sentInitial.current = initialPrompt;
      ask(initialPrompt);
    }
  }, [initialPrompt]);

  async function executeAction(key: string, a: CopilotAction) {
    try {
      if (a.kind === "navigate" && a.route) {
        location.hash = a.route;
        onClose();
        return;
      }
      if (a.kind === "create_load_draft") {
        const p = a.payload;
        let customerId: string | null = null;
        if (p.customer_name) {
          const { data: cust } = await sb.from("customers").select("id").eq("org_id", org).ilike("name", `%${p.customer_name}%`).limit(1).maybeSingle();
          customerId = cust?.id ?? null;
        }
        const stops = (Array.isArray(p.stops) ? p.stops : []).map((s: any) => ({
          type: s.type || "pickup",
          name: s.name || s.city || "Stop",
          address: { city: s.city || "", state: s.state || "" },
          appt_start: s.appt_start || null,
        }));
        const { data: loadId, error } = await sb.rpc("create_load", {
          p_org: org,
          p_data: {
            customer_id: customerId,
            customer_ref: p.customer_ref || null,
            equipment_type: p.equipment_type || "dry_van",
            linehaul_cents: p.linehaul_cents ?? 0,
            fuel_surcharge_cents: p.fuel_surcharge_cents ?? 0,
            loaded_miles: p.loaded_miles ?? null,
            stops,
          },
        });
        if (error) throw error;
        setDoneActions((m) => ({ ...m, [key]: "Load created" }));
        say("Load created from Co-Pilot draft.");
        location.hash = `#/load?id=${loadId}`;
        onClose();
        return;
      }
      if (a.kind === "assign_driver_draft") {
        const p = a.payload;
        if (!p.load_id || !p.driver_id) throw new Error("Missing load or driver id");
        const { error: iErr } = await sb.from("load_drivers").insert({
          org_id: org,
          load_id: p.load_id,
          driver_id: p.driver_id,
          role: "primary",
          truck_id: p.truck_id || null,
        });
        if (iErr) throw iErr;
        await sb.from("loads").update({
          status: "assigned",
          ...(p.truck_id ? { truck_id: p.truck_id } : {}),
        }).eq("id", p.load_id);
        setDoneActions((m) => ({ ...m, [key]: `Assigned ${p.driver_name}` }));
        say(`Assigned ${p.driver_name} to ${p.load_number}.`);
        return;
      }
      if (a.kind === "send_email_draft") {
        const p = a.payload;
        const { error } = await sb.functions.invoke("send-email", {
          body: { ...p, org_id: org, app_origin: location.origin },
        });
        if (error) throw error;
        setDoneActions((m) => ({ ...m, [key]: "Email sent" }));
        say("Email sent via Haulcheck.");
      }
    } catch (e: any) {
      setErr(e?.message || "Action failed");
    }
  }

  const starters = STARTERS_BY_PAGE[page] ?? STARTERS_BY_PAGE.ops;

  return (
    <div className="cp-wrap" role="dialog" aria-modal="true" aria-label="Haulcheck Co-Pilot" onClick={onClose}>
      <aside className="cp-drawer" onClick={(e) => e.stopPropagation()}>
        <header className="cp-head">
          <div>
            <strong>Haulcheck Co-Pilot</strong>
            <small className="muted">Context: #/{page}{entityId ? " (active record)" : ""}</small>
          </div>
          <button type="button" className="ico" onClick={onClose} aria-label="Close Co-Pilot">✕</button>
        </header>

        <div className="cp-body">
          {!turns.length && (
            <div className="cp-welcome">
              <p className="muted small">
                I see your live loads, drivers, compliance alerts and receivables for your role.
                Every action below is staged as a confirmation preview before anything changes.
              </p>
              <div className="cp-starters">
                {starters.map((s) => (
                  <button key={s} type="button" className="chip-btn" onClick={() => ask(s)}>{s}</button>
                ))}
              </div>
            </div>
          )}

          {turns.map((t, ti) => (
            <div key={ti} className={t.role === "user" ? "cp-u" : "cp-a"}>
              <div className="cp-txt">{t.text}</div>
              {!!t.actions?.length && (
                <div className="cp-actions">
                  {t.actions.map((a, ai) => {
                    const key = `${ti}-${ai}`;
                    const completed = doneActions[key];
                    return (
                      <div key={key} className="cp-action-card">
                        <div className="small muted">{a.summary}</div>
                        {a.kind === "evaluate_load" && a.payload && (
                          <div className="small">
                            Est. profit: <b>{fmtMoney(a.payload.estimated_profit_cents ?? 0)}</b> · Fleet CPM: ${(a.payload.fleet_cpm_usd ?? 0).toFixed(2)}/mi
                          </div>
                        )}
                        <div className="row-btns">
                          {a.kind !== "evaluate_load" && (
                            <button
                              type="button"
                              className="btn pri small"
                              disabled={!!completed}
                              onClick={() => executeAction(key, a)}
                            >
                              {completed || a.label}
                            </button>
                          )}
                          {a.route && a.kind !== "navigate" && (
                            <a className="btn small" href={a.route} onClick={onClose}>Open</a>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {!!t.links?.length && (
                <div className="ask-links">
                  {t.links.map((l) => <a key={l.route} className="btn" href={l.route} onClick={onClose}>{l.label}</a>)}
                </div>
              )}
            </div>
          ))}
          {busy && <p className="muted small">Checking live fleet &amp; company context…</p>}
          {err && <p className="err small">{err}</p>}
          <div ref={tail} />
        </div>

        <form className="cp-foot" onSubmit={(e) => { e.preventDefault(); ask(q); }}>
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Paste rate con text, ask who's free, or check rates…"
            aria-label="Message Haulcheck Co-Pilot"
          />
          <button type="submit" className="btn pri" disabled={busy || !q.trim()}>Send</button>
        </form>
      </aside>
    </div>
  );
}
