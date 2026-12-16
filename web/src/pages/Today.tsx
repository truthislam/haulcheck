import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { addDays, fmtMoney, fmtShort, today, weekStart } from "../lib/format";
import { IconAlert, IconCheckCircle, IconClock, IconSparkles, StatusPill } from "../components/Icons";

type Props = { org: string; role: string; canMoney: boolean; onOpenCopilot: (prompt?: string) => void; say: (m: string) => void };

export type FeedItem = {
  id: string; event_no: number; code: string; title: string; detail: string | null;
  urgency: string; status: string; route: string | null; due_on: string | null;
  subject_kind: string | null; subject_id: string | null; who: string | null;
  receipt: Record<string, unknown> | null; created_at: string; can_undo: boolean;
};
type Feed = { now: FeedItem[]; today: FeedItem[]; coming_up: FeedItem[]; handled: FeedItem[] };
type Pos = { speed_mph: number | null; stale: boolean; load: { id: string } | null };
type Strip = { moving: number; loaded: number; empty: number; revenue: number | null; cash7: number | null };

const EMPTY: Feed = { now: [], today: [], coming_up: [], handled: [] };

const SECTIONS: { key: keyof Feed; title: string; tone: "bad" | "warn" | "info" | "ok"; word: string }[] = [
  { key: "now", title: "Needs you now", tone: "bad", word: "Now" },
  { key: "today", title: "Today", tone: "warn", word: "Today" },
  { key: "coming_up", title: "Coming up", tone: "info", word: "Soon" },
  { key: "handled", title: "Handled for you", tone: "ok", word: "Done" },
];

function tomorrowMorning(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(7, 0, 0, 0);
  return d.toISOString();
}

export default function Today({ org, role, canMoney, onOpenCopilot, say }: Props) {
  const [feed, setFeed] = useState<Feed>(EMPTY);
  const [strip, setStrip] = useState<Strip | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const loadFeed = useCallback(async () => {
    const s = await sb.rpc("sync_attention_events", { p_org: org, p_today: today() });
    if (s.error) { setErr(s.error.message); }
    const f = await sb.rpc("today_feed", { p_org: org });
    if (f.error) { setErr(f.error.message); setLoaded(true); return; }
    setFeed({ ...EMPTY, ...((f.data as Feed | null) ?? {}) });
    setLoaded(true);
  }, [org]);

  const loadStrip = useCallback(async () => {
    const pos = await sb.rpc("fleet_positions", { p_org: org });
    const rows = ((pos.data as Pos[] | null) ?? []).filter((p) => !p.stale);
    const moving = rows.filter((p) => Number(p.speed_mph ?? 0) > 5).length;
    const loadedN = rows.filter((p) => p.load).length;
    let revenue: number | null = null;
    let cash7: number | null = null;
    if (canMoney) {
      const t = today();
      const [ms, inv] = await Promise.all([
        sb.rpc("money_summary", { p_org: org, p_from: weekStart(t), p_to: t }),
        sb.from("invoices").select("total_cents, paid_cents, due_on, status").eq("org_id", org).in("status", ["sent", "partially_paid", "overdue"]),
      ]);
      const sum = ms.data as { money_in_cents?: number } | null;
      revenue = sum?.money_in_cents ?? 0;
      const limit = addDays(t, 7);
      cash7 = ((inv.data as { total_cents: number; paid_cents: number; due_on: string | null }[] | null) ?? [])
        .filter((i) => i.due_on && i.due_on <= limit)
        .reduce((a, i) => a + Number(i.total_cents ?? 0) - Number(i.paid_cents ?? 0), 0);
    }
    setStrip({ moving, loaded: loadedN, empty: rows.length - loadedN, revenue, cash7 });
  }, [org, canMoney]);

  useEffect(() => { loadFeed(); loadStrip(); }, [loadFeed, loadStrip]);
  useEffect(() => {
    const t = setInterval(loadFeed, 60000);
    return () => clearInterval(t);
  }, [loadFeed]);

  const act = async (item: FeedItem, kind: "done" | "snooze" | "undo") => {
    setBusy(item.id);
    const res = kind === "done" ? await sb.rpc("resolve_event", { p_id: item.id })
      : kind === "snooze" ? await sb.rpc("snooze_event", { p_id: item.id, p_until: tomorrowMorning() })
      : await sb.rpc("undo_event", { p_id: item.id });
    setBusy(null);
    if (res.error) { say(res.error.message); return; }
    say(kind === "done" ? "Marked done." : kind === "snooze" ? "Snoozed until tomorrow 7 AM." : "Undone.");
    loadFeed();
  };

  const total = feed.now.length + feed.today.length + feed.coming_up.length;
  const hour = new Date().getHours();
  const hello = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

  return (
    <div className="today">
      <div className="head">
        <div>
          <h1>{hello}</h1>
          <p className="muted">{!loaded ? "Checking your fleet…" : total === 0 ? "Nothing needs you right now." : `${total} thing${total === 1 ? "" : "s"} on your list.`}</p>
        </div>
        <button type="button" className="btn" onClick={() => onOpenCopilot("Morning briefing: what needs attention first today?")}>
          <IconSparkles size={15} /> Brief me
        </button>
      </div>

      {strip && (
        <div className="today-strip" role="list" aria-label="Fleet right now">
          <div className="ts-item" role="listitem"><span className="ts-num">{strip.moving}</span><span className="ts-lbl">trucks moving</span></div>
          <div className="ts-item" role="listitem"><span className="ts-num">{strip.loaded}</span><span className="ts-lbl">loaded</span></div>
          <div className="ts-item" role="listitem"><span className="ts-num">{strip.empty}</span><span className="ts-lbl">empty</span></div>
          {strip.revenue !== null && role !== "dispatcher" && (
            <div className="ts-item" role="listitem"><span className="ts-num">{fmtMoney(strip.revenue)}</span><span className="ts-lbl">revenue this week</span></div>
          )}
          {strip.cash7 !== null && (
            <div className="ts-item" role="listitem"><span className="ts-num">{fmtMoney(strip.cash7)}</span><span className="ts-lbl">cash due in 7 days</span></div>
          )}
        </div>
      )}

      {err && <p className="err" role="alert">{err}</p>}

      {SECTIONS.map((s) => {
        const items = feed[s.key];
        return (
          <section key={s.key} className={`today-sec today-sec--${s.key}`} aria-labelledby={`ts-${s.key}`}>
            <h2 id={`ts-${s.key}`}>{s.title}{items.length > 0 && <span className="today-count">{items.length}</span>}</h2>
            {items.length === 0 ? (
              <p className="today-empty"><IconCheckCircle size={16} /> {s.key === "handled" ? "Nothing handled yet today." : "Nothing needs you right now."}</p>
            ) : (
              <ul className="today-list">
                {items.map((it) => (
                  <li key={it.id} className="today-card">
                    <div className="tc-icon" aria-hidden="true">
                      {s.key === "now" ? <IconAlert size={18} /> : s.key === "handled" ? <IconCheckCircle size={18} /> : <IconClock size={18} />}
                    </div>
                    <div className="tc-body">
                      <div className="tc-title">
                        <StatusPill tone={s.tone} label={s.word} />
                        <strong>{it.title}</strong>
                      </div>
                      {it.detail && <p className="muted small">{it.detail}</p>}
                      <p className="muted small">
                        {[it.due_on && `Due ${fmtShort(it.due_on)}`, (it.who === "ai" || it.status === "handled_by_ai") && "Done by Haulcheck"].filter(Boolean).join(" · ")}
                      </p>
                    </div>
                    <div className="tc-acts">
                      {it.route && <a className="btn small pri" href={it.route.startsWith("#") ? it.route : "#/" + it.route.replace(/^\//, "")}>Open</a>}
                      {s.key !== "handled" && (
                        <>
                          <button type="button" className="btn small" disabled={busy === it.id} onClick={() => act(it, "done")}>Done</button>
                          <button type="button" className="btn small" disabled={busy === it.id} onClick={() => act(it, "snooze")}>Snooze</button>
                        </>
                      )}
                      {s.key === "handled" && it.can_undo && (
                        <button type="button" className="btn small" disabled={busy === it.id} onClick={() => act(it, "undo")}>Undo</button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}
