import { useEffect, useState } from "react";
import { sb } from "../supabase";
import { label } from "../lib/format";

type Preview = { org_name: string; role: string; email: string | null };

export default function Join({ token, hasCompany, onJoined, onSkip }: {
  token: string; hasCompany: boolean; onJoined: () => void | Promise<void>; onSkip: () => void;
}) {
  const [p, setP] = useState<Preview | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    sb.rpc("invite_preview", { p_token: token }).then(({ data, error }) => {
      if (error) { setErr(error.message); setP(null); return; }
      const row = (data as Preview[] | null)?.[0];
      setP(row ?? null);
    });
  }, [token]);

  async function join() {
    setBusy(true); setErr(null);
    const { error } = await sb.rpc("accept_invite", { p_token: token });
    if (error) { setBusy(false); setErr(error.message); return; }
    await onJoined();
  }

  return (
    <main className="pad" style={{ maxWidth: 480, margin: "48px auto" }}>
      <section className="card">
        {p === undefined ? <p className="skel">Checking your invite</p> : p === null ? (
          <>
            <h1>Invite not found</h1>
            <p className="muted">This link was used, cancelled or has expired. Ask whoever sent it for a new one.</p>
          </>
        ) : (
          <>
            <h1>Join {p.org_name}</h1>
            <p>You were invited as <strong>{label(p.role)}</strong>{p.email ? <> ({p.email})</> : null}.</p>
            <button className="btn btn-primary" onClick={join} disabled={busy}>{busy ? "Joining" : "Join " + p.org_name}</button>
          </>
        )}
        {err && <p className="note note-bad" role="alert">{err}</p>}
        <p className="small"><button type="button" className="link" onClick={onSkip}>
          {hasCompany ? "Back to my company" : "Set up my own company instead"}
        </button></p>
      </section>
    </main>
  );
}
