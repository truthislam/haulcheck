// Module 11: office side of driver messages. One thread per driver, alerts to many, saved replies.
import { useCallback, useEffect, useRef, useState } from "react";
import { sb } from "../supabase";
import { ago, when } from "../lib/LiveMap";

type Thread = { driver_id: string; driver_name: string; last_body: string | null; last_at: string | null; last_from_driver: boolean | null; unread: number };
type Msg = { id: string; body: string; kind: "chat" | "alert"; created_at: string; read_at: string | null; require_ack?: boolean; acknowledged_at?: string | null; load_id: string | null; load_number: string | null; document_id: string | null; from_driver: boolean; sender: string | null };
type AckRow = { id: string; driver_name: string; body: string; require_ack: boolean; read_at: string | null; acknowledged_at: string | null; created_at: string };
type Tpl = { id: string; name: string; body: string };
type Drv = { id: string; first_name: string; last_name: string | null };

const BELL = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z" /><path d="M10 21h4" /></svg>;

export default function Messages({ org, driver, canAlert, say }: { org: string; driver: string | null; canAlert: boolean; say: (m: string) => void }) {
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [pick, setPick] = useState<string | null>(driver);
  const [msgs, setMsgs] = useState<Msg[] | null>(null);
  const [tpls, setTpls] = useState<Tpl[]>([]);
  const [body, setBody] = useState("");
  const [mode, setMode] = useState<"chat" | "alert" | "tpl">("chat");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => { if (driver) { setPick(driver); setMode("chat"); } }, [driver]);

  const loadThreads = useCallback(async () => {
    const { data, error } = await sb.rpc("message_threads", { p_org: org });
    if (error) { setErr(error.message); return; }
    setThreads((data ?? []) as Thread[]);
  }, [org]);
  const loadTpls = useCallback(async () => {
    const { data, error } = await sb.from("message_templates").select("id, name, body").eq("org_id", org).order("name");
    if (error) { setErr(error.message); return; }
    setTpls((data ?? []) as Tpl[]);
  }, [org]);
  const loadMsgs = useCallback(async () => {
    if (!pick) { setMsgs(null); return; }
    const { data, error } = await sb.rpc("message_thread", { p_org: org, p_driver: pick, p_limit: 200 });
    if (error) { setErr(error.message); return; }
    const list = ((data ?? []) as Msg[]).slice().reverse();
    setMsgs(list);
    if (list.some((m) => m.from_driver && !m.read_at)) {
      await sb.rpc("mark_thread_read", { p_org: org, p_driver: pick });
      loadThreads();
    }
  }, [org, pick, loadThreads]);

  useEffect(() => { loadThreads(); loadTpls(); }, [loadThreads, loadTpls]);
  useEffect(() => {
    setMsgs(null);
    loadMsgs();
    const t = window.setInterval(() => { if (document.visibilityState === "visible") { loadMsgs(); loadThreads(); } }, 20000);
    return () => window.clearInterval(t);
  }, [loadMsgs, loadThreads]);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [msgs]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text || !pick) return;
    setBusy(true);
    const { error } = await sb.rpc("send_message", { p_org: org, p_driver: pick, p_body: text });
    setBusy(false);
    if (error) { setErr(error.message); return; }
    setErr(null);
    setBody("");
    loadMsgs();
    loadThreads();
  }

  const sel = threads?.find((t) => t.driver_id === pick) ?? null;
  const unread = (threads ?? []).reduce((n, t) => n + Number(t.unread || 0), 0);

  return (
    <>
      <div className="head">
        <div><h1>Messages</h1><p className="muted">Text your drivers in the app. They see it on their phone next time the app is open.</p></div>
        <div className="row-btns">
          {canAlert && <button type="button" className="btn" aria-pressed={mode === "alert"} onClick={() => setMode(mode === "alert" ? "chat" : "alert")}>Send alert</button>}
          <button type="button" className="btn" aria-pressed={mode === "tpl"} onClick={() => setMode(mode === "tpl" ? "chat" : "tpl")}>Saved replies</button>
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="msgs">
        <div className="card msgs-list">
          <h2>Drivers {unread > 0 && <span className="count" aria-label={unread + " unread"}>{unread}</span>}</h2>
          {threads === null && <p className="skel">Loading</p>}
          {threads?.length === 0 && <div className="empty"><p>No drivers yet.</p><a className="btn" href="#/rec?kind=driver">Add a driver</a></div>}
          <ul className="trk-list">
            {threads?.map((t) => (
              <li key={t.driver_id}>
                <button type="button" aria-current={t.driver_id === pick && mode === "chat" ? "true" : undefined} onClick={() => { setPick(t.driver_id); setMode("chat"); }}>
                  <strong>{t.driver_name}</strong>{Number(t.unread) > 0 && <> <span className="count">{t.unread}</span></>}
                  <span className="small muted msgs-last">{t.last_body ? (t.last_from_driver ? "" : "You: ") + t.last_body : "No messages yet"}</span>
                  {t.last_at && <span className="small muted">{ago(t.last_at)}</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="card msgs-main">
          {mode === "alert" && canAlert && <AlertForm org={org} say={say} done={() => { setMode("chat"); loadThreads(); loadMsgs(); }} />}
          {mode === "tpl" && <Templates org={org} tpls={tpls} reload={loadTpls} say={say} />}
          {mode === "chat" && !pick && <div className="empty"><p>Pick a driver to see the chat.</p></div>}
          {mode === "chat" && pick && (
            <>
              <h2>{sel?.driver_name ?? "Driver"}</h2>
              <div className="chat" aria-live="polite">
                {msgs === null && <p className="skel">Loading</p>}
                {msgs?.length === 0 && <p className="muted">No messages yet. Say hi.</p>}
                {msgs?.map((m) => (
                  <div key={m.id} className={"msg " + (m.from_driver ? "msg-in" : "msg-out") + (m.kind === "alert" ? " msg-alert" : "")}>
                    {m.kind === "alert" && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                        <span className="dv-st dv-warn">{BELL}Alert</span>
                        {m.require_ack && (
                          <span className={"dv-st " + (m.acknowledged_at ? "dv-ok" : "dv-warn")}>
                            {m.acknowledged_at ? "✓ Acknowledged" : "Pending ack"}
                          </span>
                        )}
                      </div>
                    )}
                    <p>{m.body}</p>
                    <span className="small muted">
                      {m.from_driver ? "" : (m.sender ?? "Dispatch") + " · "}{when(m.created_at)}
                      {m.load_number && <> · <a href={"#/load?id=" + m.load_id}>Load {m.load_number}</a></>}
                      {!m.from_driver && (m.acknowledged_at ? " · Acknowledged" : m.read_at ? " · Seen" : " · Sent")}
                    </span>
                  </div>
                ))}
                <div ref={end} />
              </div>
              <form className="chat-send" onSubmit={send}>
                {tpls.length > 0 && (
                  <select aria-label="Saved reply" value="" onChange={(e) => { const t = tpls.find((x) => x.id === e.target.value); if (t) setBody(t.body); }}>
                    <option value="">Saved reply…</option>
                    {tpls.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                )}
                <textarea aria-label="Message" rows={2} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); (e.currentTarget.form as HTMLFormElement).requestSubmit(); } }} />
                <button type="submit" className="btn btn-primary" disabled={busy || !body.trim()}>{busy ? "Sending…" : "Send"}</button>
              </form>
            </>
          )}
        </div>
      </div>
    </>
  );
}

function AlertForm({ org, say, done }: { org: string; say: (m: string) => void; done: () => void }) {
  const [drivers, setDrivers] = useState<Drv[]>([]);
  const [all, setAll] = useState(true);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [body, setBody] = useState("");
  const [reqAck, setReqAck] = useState(true);
  const [acks, setAcks] = useState<AckRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadAlerts = useCallback(async () => {
    const [dRes, aRes] = await Promise.all([
      sb.from("drivers").select("id, first_name, last_name").eq("org_id", org).is("archived_at", null).order("first_name"),
      sb.rpc("alert_acks", { p_org: org, p_limit: 20 }),
    ]);
    if (dRes.error) setErr(dRes.error.message);
    else setDrivers((dRes.data ?? []) as Drv[]);
    if (!aRes.error && Array.isArray(aRes.data)) setAcks(aRes.data as AckRow[]);
  }, [org]);

  useEffect(() => { loadAlerts(); }, [loadAlerts]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text) return;
    if (!all && chosen.size === 0) { setErr("Pick at least one driver."); return; }
    setBusy(true);
    const { data, error } = await sb.rpc("send_alert", { p_org: org, p_drivers: all ? null : [...chosen], p_body: text, p_load: null, p_require_ack: reqAck });
    setBusy(false);
    if (error) { setErr(error.message); return; }
    const n = typeof data === "number" ? data : null;
    say(n != null ? `Alert sent to ${n} driver${n === 1 ? "" : "s"}` : "Alert sent");
    setBody("");
    await loadAlerts();
    done();
  }
  const toggle = (id: string) => setChosen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div style={{ display: "grid", gap: "var(--space-md)" }}>
      <form onSubmit={send}>
        <h2>Send an alert</h2>
        <p className="small muted">For weather, road closures or a yard notice. Drivers see a red Alert badge and an Acknowledge button when required.</p>
        {err && <p className="note note-bad" role="alert">{err}</p>}
        <fieldset className="field">
          <legend>Who gets it</legend>
          <label><input type="radio" checked={all} onChange={() => setAll(true)} /> All active drivers ({drivers.length})</label>
          <label><input type="radio" checked={!all} onChange={() => setAll(false)} /> Only some</label>
          {!all && (
            <ul className="msgs-pick">
              {drivers.map((d) => (
                <li key={d.id}><label><input type="checkbox" checked={chosen.has(d.id)} onChange={() => toggle(d.id)} /> {[d.first_name, d.last_name].filter(Boolean).join(" ")}</label></li>
              ))}
            </ul>
          )}
        </fieldset>
        <div className="field">
          <label htmlFor="alert-body">Message</label>
          <textarea id="alert-body" rows={3} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} />
        </div>
        <label className="small" style={{ display: "flex", alignItems: "center", gap: 6, marginBlock: 8 }}>
          <input type="checkbox" checked={reqAck} onChange={(e) => setReqAck(e.target.checked)} />
          Require driver acknowledgement (track who has seen it)
        </label>
        <button type="submit" className="btn btn-primary" disabled={busy || !body.trim()}>{busy ? "Sending…" : "Send alert"}</button>
      </form>
      {acks.length > 0 && (
        <div>
          <h3>Recent alerts &amp; acknowledgements</h3>
          <ul className="rows">
            {acks.map((a) => (
              <li key={a.id}>
                <span><strong>{a.driver_name}</strong>: {a.body}<br /><span className="small muted">{when(a.created_at)}</span></span>
                <span className="small" style={{ fontWeight: 600, color: a.acknowledged_at ? "var(--money-in)" : a.require_ack ? "var(--money-out)" : "var(--muted)" }}>
                  {a.acknowledged_at ? "✓ Acknowledged" : a.require_ack ? "⚠ Pending ack" : a.read_at ? "Seen" : "Unread"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Templates({ org, tpls, reload, say }: { org: string; tpls: Tpl[]; reload: () => void; say: (m: string) => void }) {
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const [err, setErr] = useState<string | null>(null);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !body.trim()) return;
    const { error } = await sb.from("message_templates").insert({ org_id: org, name: name.trim(), body: body.trim() });
    if (error) { setErr(error.message); return; }
    setErr(null); setName(""); setBody("");
    say("Saved reply added");
    reload();
  }
  async function del(id: string) {
    if (!window.confirm("Delete this saved reply?")) return;
    const { error } = await sb.from("message_templates").delete().eq("id", id);
    if (error) { setErr(error.message); return; }
    say("Saved reply deleted");
    reload();
  }

  return (
    <>
      <h2>Saved replies</h2>
      <p className="small muted">Short messages you send a lot, like "Send me the BOL" or "Call me when you're loaded".</p>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {tpls.length === 0 && <p className="muted">None yet.</p>}
      <ul className="rows">
        {tpls.map((t) => (
          <li key={t.id}><span><strong>{t.name}</strong><br /><span className="small muted">{t.body}</span></span><button type="button" className="link" onClick={() => del(t.id)}>Delete</button></li>
        ))}
      </ul>
      <form onSubmit={add}>
        <div className="field"><label htmlFor="tpl-name">Name</label><input id="tpl-name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div className="field"><label htmlFor="tpl-body">Message</label><textarea id="tpl-body" rows={2} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} /></div>
        <button type="submit" className="btn">Add saved reply</button>
      </form>
    </>
  );
}
