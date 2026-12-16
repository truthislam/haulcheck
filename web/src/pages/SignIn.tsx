import { useState } from "react";
import { isDemo, sb } from "../supabase";
import { switchDemoRole } from "../demo/client";
import Mark from "../Mark";

type Mode = "signin" | "signup";

export default function SignIn() {
  const url = new URLSearchParams(location.search);
  const [mode, setMode] = useState<Mode>(url.get("mode") === "signup" ? "signup" : "signin");
  const [email, setEmail] = useState(url.get("email") ?? "");
  const [password, setPassword] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState("");
  const [msg, setMsg] = useState<{ text: string; err: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const signup = mode === "signup";

  function switchTo(m: Mode) { setMode(m); setMsg(null); setPassword(""); setOtpSent(false); setOtpCode(""); }

  async function submit() {
    setBusy(true); setMsg(null);
    if (signup) {
      const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin } });
      setBusy(false);
      if (error) return setMsg({ text: error.message, err: true });
      // With email confirmation on, Supabase returns no session until the link is clicked.
      if (!data.session) setMsg({ text: `Check ${email} for a confirmation link, then come back and sign in.`, err: false });
    } else {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      setBusy(false);
      if (error) setMsg({ text: error.message === "Invalid login credentials" ? "Wrong email or password. New here? Create an account below." : error.message, err: true });
    }
  }

  async function emailLink() {
    setBusy(true); setMsg(null);
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin, shouldCreateUser: true } });
    setBusy(false);
    if (error) return setMsg({ text: error.message, err: true });
    setOtpSent(true);
    setMsg({ text: `6-digit confirmation code & link sent to ${email}.`, err: false });
  }

  async function verifyCode() {
    if (!otpCode.trim()) return;
    setBusy(true); setMsg(null);
    const { error } = await sb.auth.verifyOtp({ email, token: otpCode.trim(), type: "email" });
    setBusy(false);
    if (error) setMsg({ text: error.message, err: true });
  }

  return (
    <form className="card narrow" onSubmit={(e) => { e.preventDefault(); otpSent ? verifyCode() : submit(); }}>
      <Mark solo />
      <h1>{signup ? "Create your account" : "Sign in"}</h1>
      {signup && <p className="muted">Free 14-day trial. Every feature, no credit card needed.</p>}
      <label>Email<input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      {otpSent ? (
        <>
          <label>6-digit verification code
            <input required inputMode="numeric" maxLength={8} placeholder="123456" value={otpCode} onChange={(e) => setOtpCode(e.target.value)} />
          </label>
          <button className="primary" disabled={busy || otpCode.trim().length < 6}>
            {busy ? "Verifying…" : "Verify & sign in"}
          </button>
          <button type="button" className="link" onClick={() => setOtpSent(false)}>Back to password</button>
        </>
      ) : (
        <>
          <label>Password
            <input type="password" required minLength={signup ? 8 : undefined}
              autoComplete={signup ? "new-password" : "current-password"}
              value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          {signup && <p className="muted">At least 8 characters.</p>}
          <button className="primary" disabled={busy || !email || (signup ? password.length < 8 : !password)}>
            {busy ? "One moment…" : signup ? "Create account" : "Sign in"}
          </button>
          <button type="button" className="link" disabled={busy || !email} onClick={emailLink}>
            {signup ? "Or confirm with a 6-digit email code" : "Email me a 6-digit code / sign-in link"}
          </button>
        </>
      )}
      {msg && <p className={msg.err ? "err" : "muted"} role="status">{msg.text}</p>}
      <p className="muted">
        {signup ? "Already have an account? " : "New to Haulcheck? "}
        <button type="button" className="link" onClick={() => switchTo(signup ? "signin" : "signup")}>
          {signup ? "Sign in" : "Create an account"}
        </button>
      </p>
      {isDemo && (
        <div className="demo-auth-box">
          <p className="muted small">Interactive demo quick launch</p>
          <div className="row-btns" style={{ flexWrap: "wrap" }}>
            <button type="button" className="btn pri" onClick={() => { switchDemoRole("owner"); location.hash = "#/ops"; }}>Owner Demo</button>
            <button type="button" className="btn" onClick={() => { switchDemoRole("dispatcher"); location.hash = "#/ops"; }}>Dispatcher Demo</button>
            <button type="button" className="btn" onClick={() => { switchDemoRole("accountant"); location.hash = "#/ops"; }}>Accountant Demo</button>
            <button type="button" className="btn" onClick={() => { switchDemoRole("driver"); location.hash = "#/"; }}>Driver Demo</button>
            <a className="btn" href="../">Website</a>
          </div>
        </div>
      )}
    </form>
  );
}
