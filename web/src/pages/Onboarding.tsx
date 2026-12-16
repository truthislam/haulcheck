import { useState } from "react";
import type { FormEvent } from "react";
import { sb } from "../supabase";
import Mark from "../Mark";
import { Steps } from "./Setup";

const ZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles"];

export default function Onboarding({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState("");
  const [tz, setTz] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErr(null);
    const { error } = await sb.rpc("create_organization", { p_name: name, p_timezone: tz });
    setBusy(false);
    if (error) return setErr(error.message);
    location.hash = "#/setup?step=truck";
    onCreated();
  }

  return (
    <form className="card narrow" onSubmit={submit}>
      <Mark solo />
      <Steps at="company" done={() => false} />
      <h1>Set up your company</h1>
      <p className="muted small">Step 1 of 4. Next you add a truck, a driver and your first load.</p>
      <label>Company name<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label>Time zone
        <select value={tz} onChange={(e) => setTz(e.target.value)}>
          {[...new Set([tz, ...ZONES])].map((z) => <option key={z}>{z}</option>)}
        </select>
      </label>
      <button className="primary" disabled={busy || !name.trim()}>Start free beta</button>
      <p className="muted small">Free while Haulcheck is in beta. No card needed.</p>
      {err && <p className="err">{err}</p>}
    </form>
  );
}
