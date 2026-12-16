import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { sb } from "../supabase";
import { DocUpload } from "./Import";

type Say = (msg: string) => void;
export const STEPS: [string, string][] = [["company", "Company"], ["truck", "Truck"], ["driver", "Driver"], ["load", "First load"]];
export type Have = { truck: number; driver: number; load: number };

/* Setup progress from real rows. The company step is done once you are inside the app. */
export async function setupState(org: string): Promise<Have | null> {
  const n = (q: PromiseLike<{ count: number | null; error: unknown }>) => q;
  const [t, d, l, x] = await Promise.all([
    n(sb.from("assets").select("id", { count: "exact", head: true }).eq("org_id", org).eq("kind", "truck").is("archived_at", null)),
    n(sb.from("drivers").select("id", { count: "exact", head: true }).eq("org_id", org).is("archived_at", null)),
    n(sb.from("loads").select("id", { count: "exact", head: true }).eq("org_id", org)),
    n(sb.from("document_extractions").select("id", { count: "exact", head: true }).eq("org_id", org)),
  ]);
  if (t.error || d.error || l.error || x.error) return null;
  return { truck: t.count ?? 0, driver: d.count ?? 0, load: (l.count ?? 0) + (x.count ?? 0) };
}
export function nextStep(h: Have) { return !h.truck ? "truck" : !h.driver ? "driver" : !h.load ? "load" : null; }

const CHECK = <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12l4 4L19 6" /></svg>;

export function Steps({ at, done }: { at: string; done: (k: string) => boolean }) {
  return (
    <ol className="wsteps" aria-label="Setup steps">
      {STEPS.map(([k, name], i) => {
        const ok = done(k);
        return (
          <li key={k} aria-current={k === at ? "step" : undefined} className={ok ? "ok" : undefined}>
            <i>{ok ? CHECK : i + 1}</i><span>{name}{ok && <small> · Done</small>}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Frame({ step, have, title, blurb, children }: { step: string; have: Have | null; title: string; blurb: string; children: ReactNode }) {
  const done = (k: string) => k === "company" || (!!have && (have as Record<string, number>)[k] > 0);
  return (
    <>
      <div className="head"><div><h1>Set up Haulcheck</h1><p className="muted">Four short steps. Skip any of them and come back from the Setup button up top.</p></div></div>
      <Steps at={step} done={done} />
      <section className="sheet" aria-labelledby="wz-h">
        <div><h2 id="wz-h">{title}</h2><p className="muted">{blurb}</p></div>
        {children}
      </section>
    </>
  );
}

export default function Setup({ org, step, say, onChange }: { org: string; step: string | null; say: Say; onChange: () => void }) {
  const [have, setHave] = useState<Have | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [truck, setTruck] = useState({ unit: "", year: "", make: "", plate: "", state: "" });
  const [drv, setDrv] = useState({ first: "", last: "", phone: "", type: "owner_operator" });

  const refresh = async () => { const h = await setupState(org); setHave(h); onChange(); return h; };
  useEffect(() => { setupState(org).then(setHave); }, [org]);

  const at = step && STEPS.some(([k]) => k === step) && step !== "company" ? step : have ? (nextStep(have) ?? "done") : "truck";
  const go = (s: string) => { setErr(""); location.hash = "#/setup?step=" + s; };
  const after = (s: string) => (s === "truck" ? "driver" : s === "driver" ? "load" : "done");

  async function addTruck(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErr("");
    const year = parseInt(truck.year, 10);
    const { error } = await sb.from("assets").insert({
      org_id: org, kind: "truck", unit_number: truck.unit.trim(),
      year: year > 1950 && year < 2100 ? year : null, make: truck.make.trim() || null,
      plate: truck.plate.trim() || null, plate_state: truck.state.trim().toUpperCase().slice(0, 2) || null,
    });
    setBusy(false);
    if (error) return setErr(/duplicate|unique/i.test(error.message) ? `You already have a truck numbered ${truck.unit}.` : error.message);
    say(`Truck ${truck.unit.trim()} added.`); await refresh(); go("driver");
  }

  async function addDriver(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErr("");
    const { error } = await sb.from("drivers").insert({
      org_id: org, first_name: drv.first.trim(), last_name: drv.last.trim(), phone: drv.phone.trim() || null, employment_type: drv.type,
    });
    setBusy(false);
    if (error) return setErr(error.message);
    say(`${drv.first.trim()} added as a driver.`); await refresh(); go("load");
  }

  const skip = (s: string) => <button type="button" className="link" onClick={() => go(after(s))}>Skip for now</button>;
  const already = (s: "truck" | "driver") => have && have[s] > 0 && (
    <div className="note"><span><b>{CHECK} Done.</b> You have {have[s]} {s === "truck" ? (have[s] === 1 ? "truck" : "trucks") : (have[s] === 1 ? "driver" : "drivers")} already. Add another or keep going.</span><button type="button" className="btn" onClick={() => go(after(s))}>Next step</button></div>
  );

  if (at === "truck") return (
    <Frame step="truck" have={have} title="Add your truck" blurb="Just the unit number is needed. The rest helps with IFTA, registration reminders and settlements.">
      {already("truck")}
      <form className="form-grid" onSubmit={addTruck}>
        <div className="field"><label htmlFor="wz-unit">Unit number</label><input id="wz-unit" required value={truck.unit} onChange={(e) => setTruck({ ...truck, unit: e.target.value })} placeholder="101" /></div>
        <div className="field"><label htmlFor="wz-year">Year</label><input id="wz-year" inputMode="numeric" value={truck.year} onChange={(e) => setTruck({ ...truck, year: e.target.value })} placeholder="2021" /></div>
        <div className="field"><label htmlFor="wz-make">Make</label><input id="wz-make" value={truck.make} onChange={(e) => setTruck({ ...truck, make: e.target.value })} placeholder="Freightliner" /></div>
        <div className="field"><label htmlFor="wz-plate">Plate</label><input id="wz-plate" value={truck.plate} onChange={(e) => setTruck({ ...truck, plate: e.target.value })} /></div>
        <div className="field"><label htmlFor="wz-pst">Plate state</label><input id="wz-pst" maxLength={2} value={truck.state} onChange={(e) => setTruck({ ...truck, state: e.target.value })} placeholder="MN" /></div>
        <div className="wz-acts"><button className="btn btn-primary" disabled={busy || !truck.unit.trim()}>{busy ? "Saving…" : "Add truck"}</button>{skip("truck")}</div>
      </form>
      {err && <p className="err" role="alert">{err}</p>}
    </Frame>
  );

  if (at === "driver") return (
    <Frame step="driver" have={have} title="Add a driver" blurb="If you drive your own truck, add yourself. Drivers are free on every plan.">
      {already("driver")}
      <form className="form-grid" onSubmit={addDriver}>
        <div className="field"><label htmlFor="wz-first">First name</label><input id="wz-first" required value={drv.first} onChange={(e) => setDrv({ ...drv, first: e.target.value })} /></div>
        <div className="field"><label htmlFor="wz-last">Last name</label><input id="wz-last" required value={drv.last} onChange={(e) => setDrv({ ...drv, last: e.target.value })} /></div>
        <div className="field"><label htmlFor="wz-phone">Phone</label><input id="wz-phone" type="tel" value={drv.phone} onChange={(e) => setDrv({ ...drv, phone: e.target.value })} /></div>
        <div className="field"><label htmlFor="wz-type">Works as</label>
          <select id="wz-type" value={drv.type} onChange={(e) => setDrv({ ...drv, type: e.target.value })}>
            <option value="owner_operator">Owner-operator</option>
            <option value="company_driver">Company driver</option>
            <option value="lease_purchase">Lease-purchase</option>
          </select>
        </div>
        <div className="wz-acts"><button className="btn btn-primary" disabled={busy || !drv.first.trim() || !drv.last.trim()}>{busy ? "Saving…" : "Add driver"}</button>{skip("driver")}</div>
      </form>
      {err && <p className="err" role="alert">{err}</p>}
    </Frame>
  );

  if (at === "load") return (
    <Frame step="load" have={have} title="Add your first load" blurb="Drop the rate confirmation from the broker. Haulcheck reads it and fills in the load: stops, times, rate and reference numbers. You check it before it is saved.">
      <DocUpload org={org} kind="rate_con" title="Rate confirmation" blurb="Drop the rate con here: PDF or a photo." accept=".pdf,image/*" ok={/\.(pdf|png|jpe?g|heic|webp)$/i}
        say={(m) => { say(m); refresh(); }} />
      <div className="wz-acts">
        <a className="btn" href="#/load">Type the load in instead</a>
        <a className="btn" href="#/rec?kind=carrier">Add a partner carrier</a>
        <button type="button" className="link" onClick={() => go("done")}>{have?.load ? "Finish" : "Skip for now"}</button>
      </div>
    </Frame>
  );

  const left = have ? nextStep(have) : null;
  return (
    <Frame step="done" have={have} title={left ? "Setup is almost done" : "You are set up"} blurb={left ? "You skipped a step. Finish it any time from the Setup button up top." : "Your truck, driver and first load are in. Here is where to go next."}>
      <div className="wz-acts">
        {left && <button type="button" className="btn btn-primary" onClick={() => go(left)}>Finish: {STEPS.find(([k]) => k === left)?.[1]}</button>}
        <a className="btn" href="#/dispatch">Dispatch board</a>
        <a className="btn" href="#/loads">Loads</a>
        <a className="btn" href="#/money">Money</a>
      </div>
      <p className="muted small">Stuck? Press the question mark at the top of any page and ask Haulcheck.</p>
    </Frame>
  );
}
