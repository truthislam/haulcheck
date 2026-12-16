import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { fmtShort, label } from "../lib/format";
import { ROLE_DESCRIPTIONS } from "../lib/permissions";
import { StatusPill } from "../components/Icons";

type Member = { id: string; user_id: string; role: string; first_name: string | null; last_name: string | null; phone: string | null; joined_at: string | null; pay_profile_id: string | null; pay_profile_name?: string | null };
type Invite = { id: string; email: string | null; role: string; driver_id: string | null; created_at: string; expires_at: string; accepted_at: string | null; revoked_at: string | null };
type Driver = { id: string; first_name: string; last_name: string; employment_type: string; dispatch_blocked?: boolean; terminal?: string | null; member_id?: string | null };
type PayProfile = { id: string; name: string };

const ROLES = ["owner", "admin", "dispatcher", "accountant", "maintenance", "driver"] as const;

export default function Team({ org, isOwner, say }: { org: string; isOwner: boolean; say: (m: string) => void }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [allDrivers, setAllDrivers] = useState<Driver[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [profiles, setProfiles] = useState<PayProfile[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [addKind, setAddKind] = useState<"staff" | "driver">("staff");
  const [form, setForm] = useState({ email: "", role: "dispatcher", driver: "" });
  const [link, setLink] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [m, i, d, dAll, pp, u] = await Promise.all([
      sb.from("members").select("id, user_id, role, first_name, last_name, phone, joined_at, pay_profile_id").eq("org_id", org).is("archived_at", null).order("joined_at"),
      sb.from("invites").select("id, email, role, driver_id, created_at, expires_at, accepted_at, revoked_at").eq("org_id", org).is("accepted_at", null).is("revoked_at", null).order("created_at", { ascending: false }),
      sb.from("drivers").select("id, first_name, last_name, employment_type").eq("org_id", org).is("member_id", null).is("archived_at", null).order("first_name"),
      sb.from("drivers").select("id, first_name, last_name, employment_type, dispatch_blocked, terminal, member_id").eq("org_id", org).is("archived_at", null).order("first_name"),
      sb.from("pay_profiles").select("id, name").eq("org_id", org).is("archived_at", null).neq("applies_to", "driver").neq("applies_to", "owner").order("name"),
      sb.auth.getUser(),
    ]);
    const e = m.error ?? i.error ?? d.error;
    if (e) { setErr(e.message); return; }
    setErr(null);
    setMembers((m.data ?? []) as Member[]);
    setInvites((i.data ?? []) as Invite[]);
    setDrivers((d.data ?? []) as Driver[]);
    setAllDrivers((dAll.data ?? []) as Driver[]);
    if (!pp.error && pp.data) setProfiles(pp.data as PayProfile[]);
    setMe(u.data.user?.id ?? null);
  }, [org]);
  useEffect(() => { load(); }, [load]);

  async function setRole(m: Member, role: string) {
    const { error } = await sb.rpc("set_member_role", { p_member: m.id, p_role: role });
    if (error) { setErr(error.message); return; }
    say("Role changed to " + label(role));
    load();
  }
  async function setPayProfile(m: Member, pay_profile_id: string) {
    const { error } = await sb.from("members").update({ pay_profile_id: pay_profile_id || null }).eq("id", m.id);
    if (error) { setErr(error.message); return; }
    say("Updated staff pay profile.");
    load();
  }
  async function archive(m: Member) {
    if (!window.confirm("Remove " + name(m) + " from your company? They lose access right away.")) return;
    const { error } = await sb.rpc("archive_member", { p_member: m.id });
    if (error) { setErr(error.message); return; }
    say(name(m) + " removed");
    load();
  }
  async function invite(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr(null); setLink(null);
    const { data, error } = await sb.rpc("create_invite", {
      p_org: org, p_email: form.email.trim() || null, p_role: form.role,
      p_driver: form.role === "driver" && form.driver ? form.driver : null,
    });
    setBusy(false);
    if (error) { setErr(error.message); return; }
    const token = (data as { token: string }).token;
    setLink(location.origin + location.pathname + "#/join?token=" + encodeURIComponent(token));
    setForm({ email: "", role: form.role, driver: "" });
    load();
  }
  async function revoke(i: Invite) {
    const { error } = await sb.rpc("revoke_invite", { p_id: i.id });
    if (error) { setErr(error.message); return; }
    say("Invite cancelled");
    load();
  }
  async function copy() {
    if (!link) return;
    try { await navigator.clipboard.writeText(link); say("Link copied"); } catch { say("Copy failed. Select the link and copy it."); }
  }

  const roles = isOwner ? ROLES : ROLES.filter((r) => r !== "owner");
  const driverName = (id: string | null) => { const d = drivers.find((x) => x.id === id); return d ? d.first_name + " " + d.last_name : null; };

  return (
    <>
      <div className="head">
        <div><h1>Team &amp; Directory</h1><p className="muted">Office staff, dispatchers, and drivers in one place. Customize access anytime under Users &amp; Roles.</p></div>
        <div className="acts">
          <a className="btn" href="#/settings?tab=roles">Users &amp; Roles permissions</a>
          <a className="btn btn-primary" href="#/onboard-oo">Sign on owner-operator</a>
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}

      <section className="card">
        <div className="head" style={{ margin: 0 }}>
          <h2>Add someone</h2>
          <div className="filters" role="group" aria-label="Person kind" style={{ margin: 0 }}>
            <button type="button" className="chip" aria-current={addKind === "staff" ? "true" : undefined} onClick={() => { setAddKind("staff"); setForm((p) => ({ ...p, role: p.role === "driver" ? "dispatcher" : p.role })); }}>Office staff</button>
            <button type="button" className="chip" aria-current={addKind === "driver" ? "true" : undefined} onClick={() => { setAddKind("driver"); setForm((p) => ({ ...p, role: "driver" })); }}>Invite driver</button>
          </div>
        </div>
        {addKind === "driver" && (
          <p className="muted small" style={{ marginTop: 8 }}>
            Creating a brand new driver or owner-operator? Use <a href="#/rec?kind=driver">Add driver</a> or <a href="#/onboard-oo">Sign on owner-operator</a>, or send an app login invite below.
          </p>
        )}
        <form className="form-grid" style={{ marginTop: 10 }} onSubmit={invite}>
          {addKind === "staff" && (
            <label className="field"><span>Role</span>
              <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                {roles.filter((r) => r !== "driver").map((r) => <option key={r} value={r}>{label(r)}</option>)}
              </select>
              <small className="muted">{ROLE_DESCRIPTIONS[form.role]?.summary}</small>
            </label>
          )}
          <label className="field"><span>Email</span>
            <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="name@company.com" />
          </label>
          {addKind === "driver" && (
            <label className="field"><span>Link existing driver record</span>
              <select value={form.driver} onChange={(e) => setForm({ ...form, driver: e.target.value })}>
                <option value="">New driver (no record yet)</option>
                {drivers.map((d) => <option key={d.id} value={d.id}>{d.first_name} {d.last_name}</option>)}
              </select>
              <small className="muted">They set their own password and get the driver portal link.</small>
            </label>
          )}
          <div style={{ alignSelf: "end" }}><button className="btn btn-primary" disabled={busy}>{busy ? "Sending link…" : "Send invite link"}</button></div>
        </form>
        {link && (
          <div className="note" role="status" style={{ marginTop: 10 }}>
            <p>Send this link by text or email. It works once and expires in 7 days.</p>
            <p><input readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="Invite link" style={{ width: "100%" }} /></p>
            <button type="button" className="btn" onClick={copy}>Copy link</button>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-h">
          <h2>Office staff ({(members ?? []).filter((m) => m.role !== "driver").length})</h2>
          <a className="link" href="#/settings?tab=roles">Fine-tune permissions</a>
        </div>
        {members === null ? <p className="skel">Loading</p> : members.length === 0 ? <p className="empty">No one yet.</p> : (
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>Name</th><th>Phone</th><th>Joined</th><th>Role</th><th>Pay terms</th><th></th></tr></thead>
              <tbody>
                {members.map((m) => {
                  const self = m.user_id === me;
                  const locked = self || (m.role === "owner" && !isOwner);
                  return (
                    <tr key={m.id}>
                      <td data-l="Name">{name(m)}{self && <span className="muted small"> (you)</span>}</td>
                      <td data-l="Phone">{m.phone ?? "—"}</td>
                      <td data-l="Joined">{m.joined_at ? fmtShort(m.joined_at.slice(0, 10)) : "—"}</td>
                      <td data-l="Role">
                        {locked ? label(m.role) : (
                          <select value={m.role} aria-label={"Role for " + name(m)} onChange={(e) => setRole(m, e.target.value)}>
                            {roles.map((r) => <option key={r} value={r}>{label(r)}</option>)}
                          </select>
                        )}
                      </td>
                      <td data-l="Pay terms">
                        {m.role === "driver" ? "Driver profile" : (
                          <select value={m.pay_profile_id ?? ""} aria-label={"Pay profile for " + name(m)} onChange={(e) => setPayProfile(m, e.target.value)}>
                            <option value="">None / salaried</option>
                            {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                          </select>
                        )}
                      </td>
                      <td>{!locked && <button className="btn" onClick={() => archive(m)}>Remove</button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-h">
          <h2>Drivers roster ({allDrivers.length})</h2>
          <a className="btn" href="#/drivers">Manage drivers</a>
        </div>
        {allDrivers.length === 0 ? <p className="muted">No drivers added yet.</p> : (
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>Driver</th><th>Type</th><th>Terminal</th><th>Dispatch status</th><th>App login</th></tr></thead>
              <tbody>
                {allDrivers.map((d) => (
                  <tr key={d.id}>
                    <td data-l="Driver"><a href={`#/rec?kind=driver&id=${d.id}`}><strong>{d.first_name} {d.last_name}</strong></a></td>
                    <td data-l="Type">{label(d.employment_type)}</td>
                    <td data-l="Terminal">{d.terminal || "—"}</td>
                    <td data-l="Dispatch">{d.dispatch_blocked ? <StatusPill tone="bad" label="Blocked" /> : <StatusPill tone="ok" label="Active" />}</td>
                    <td data-l="Login">{d.member_id ? "Connected" : "Not linked"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <h2>Waiting to join</h2>
        {invites.length === 0 ? <p className="empty">No open invites.</p> : (
          <ul className="rows">
            {invites.map((i) => {
              const expired = new Date(i.expires_at) < new Date();
              return (
                <li key={i.id}>
                  <span>
                    <strong>{label(i.role)}</strong>{" "}
                    {i.email ?? "anyone with the link"}
                    {driverName(i.driver_id) && <> · {driverName(i.driver_id)}</>}
                    <span className="muted small"> · sent {fmtShort(i.created_at.slice(0, 10))}</span>{" "}
                    {expired
                      ? <span className="small" style={{ color: "var(--money-out)" }}>✕ Expired</span>
                      : <span className="small muted">◷ Expires {fmtShort(i.expires_at.slice(0, 10))}</span>}
                  </span>
                  <button className="btn" onClick={() => revoke(i)}>{expired ? "Clear" : "Cancel invite"}</button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}

function name(m: Member) {
  const n = [m.first_name, m.last_name].filter(Boolean).join(" ");
  return n || "Unnamed member";
}
