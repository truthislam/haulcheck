import { useEffect, useState } from "react";
import { sb } from "../supabase";
import { cents, parseDate, parseNum } from "../lib/csv";
import { fmtShort, money, weekStart } from "../lib/format";

type Trip = { trip_id: string; date: string; origin: string; destination: string; miles: string; linehaul: string; fuel: string; other: string; other_description: string };
type Raw = {
  period_start?: string | null; period_end?: string | null; total_paid_cents?: number | null;
  trips?: { trip_id?: string | null; date?: string | null; origin?: string | null; destination?: string | null; miles?: number | null;
    linehaul_cents?: number | null; fuel_surcharge_cents?: number | null; other_cents?: number | null; other_description?: string | null }[];
};

const dollars = (c: number | null | undefined) => (c ? (c / 100).toFixed(2) : "");
const COLS: { k: keyof Trip; label: string; num?: boolean; w: string }[] = [
  { k: "trip_id", label: "Trip number", w: "9rem" },
  { k: "date", label: "Date", w: "9rem" },
  { k: "origin", label: "From", w: "10rem" },
  { k: "destination", label: "To", w: "10rem" },
  { k: "miles", label: "Miles", num: true, w: "5rem" },
  { k: "linehaul", label: "Base pay", num: true, w: "6.5rem" },
  { k: "fuel", label: "Fuel surcharge", num: true, w: "6.5rem" },
  { k: "other", label: "Other pay", num: true, w: "6.5rem" },
];

export default function StatementReview({ id, onDone, say }: { id: string; onDone: (week: string | null) => void; say: (msg: string) => void }) {
  const [name, setName] = useState("");
  const [raw, setRaw] = useState<Raw | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [warns, setWarns] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "gone" | "busy">("loading");

  useEffect(() => {
    let live = true;
    (async () => {
      const { data, error } = await sb.from("document_extractions").select("status, result, warnings, documents(file_name)").eq("id", id).maybeSingle();
      if (!live) return;
      if (error || !data) { setErr(error?.message ?? "This file was not found."); setState("gone"); return; }
      const d = data as unknown as { status: string; result: Raw | null; warnings: string[] | null; documents: { file_name: string | null } | null };
      setName(d.documents?.file_name ?? "Statement");
      if (d.status !== "needs_review") { setErr("This statement is already done. There is nothing left to check."); setState("gone"); return; }
      const r = d.result ?? {};
      setRaw(r); setWarns(d.warnings ?? []);
      setTrips((r.trips ?? []).map((t) => ({
        trip_id: t.trip_id ?? "", date: t.date ?? "", origin: t.origin ?? "", destination: t.destination ?? "", miles: t.miles ? String(t.miles) : "",
        linehaul: dollars(t.linehaul_cents), fuel: dollars(t.fuel_surcharge_cents), other: dollars(t.other_cents), other_description: t.other_description ?? "",
      })));
      setState("ready");
    })();
    return () => { live = false; };
  }, [id]);

  const pay = (t: Trip) => (cents(t.linehaul) ?? 0) + (cents(t.fuel) ?? 0) + (cents(t.other) ?? 0);
  const sum = trips.reduce((a, t) => a + pay(t), 0);
  const stated = raw?.total_paid_cents ?? null;
  const off = stated != null && stated !== sum;
  const set = (i: number, k: keyof Trip, v: string) => setTrips(trips.map((t, j) => (j === i ? { ...t, [k]: v } : t)));

  async function accept() {
    const out = [];
    for (const [i, t] of trips.entries()) {
      const date = parseDate(t.date);
      if (!t.trip_id.trim()) return setErr(`Row ${i + 1} needs a trip number.`);
      if (!date) return setErr(`Row ${i + 1} needs a date, like 2026-03-14.`);
      if (pay(t) <= 0) return setErr(`Row ${i + 1} has no pay. Fix it or take the row out.`);
      out.push({
        trip_id: t.trip_id.trim(), date, origin: t.origin.trim() || null, destination: t.destination.trim() || null, miles: parseNum(t.miles),
        linehaul_cents: cents(t.linehaul) ?? 0, fuel_surcharge_cents: cents(t.fuel) ?? 0, other_cents: cents(t.other) ?? 0, other_description: t.other_description || null,
      });
    }
    if (!out.length) return setErr("There are no trips left to add.");
    setState("busy"); setErr("");
    const { data, error } = await sb.rpc("create_loads_from_statement", {
      p_extraction: id,
      p_result: { period_start: raw?.period_start ?? null, period_end: raw?.period_end ?? null, total_paid_cents: sum, trips: out },
    });
    if (error) { setState("ready"); return setErr("The trips could not be added. " + error.message); }
    const res = data as { created: number; skipped: number; money_in_cents: number };
    say(`Added ${res.created} paid loads, ${money(res.money_in_cents)} in.` + (res.skipped ? ` Skipped ${res.skipped} already on the books.` : ""));
    onDone(weekStart(out.reduce((a, t) => (t.date > a ? t.date : a), out[0].date)));
  }

  async function reject() {
    setState("busy"); setErr("");
    const { error } = await sb.rpc("reject_extraction", { p_extraction: id, p_reason: "Thrown out at review" });
    if (error) { setState("ready"); return setErr("The file could not be thrown out. " + error.message); }
    say("Statement thrown out. Nothing was added.");
    onDone(null);
  }

  if (state === "loading") return <div className="skel" aria-label="Opening the statement"><i /><i /><i /><i /></div>;
  if (state === "gone") return <div className="empty"><h2>Nothing to check here</h2><p className="muted">{err}</p><a className="btn" href="#/inbox">Back to the inbox</a></div>;

  const period = raw?.period_start && raw?.period_end && parseDate(raw.period_start) && parseDate(raw.period_end)
    ? `${fmtShort(raw.period_start)} to ${fmtShort(raw.period_end)}` : null;
  return (
    <>
      <div className="head"><div><h1>Check the statement</h1><p className="muted">{name}{period ? `, ${period}` : ""}. Fix anything that was read wrong, then add the trips.</p></div></div>
      <section className="sheet" aria-label="Trips on this statement">
        {warns.length > 0 && <div className="note"><ul className="warns">{warns.map((w, i) => <li key={i}>{w}</li>)}</ul></div>}
        <div className="tally">
          <div><b>{trips.length}</b><span className="muted small">trips</span></div>
          <div><b>{money(sum, true)}</b><span className="muted small">adds up to</span></div>
          <div><b>{stated == null ? "Not shown" : money(stated, true)}</b><span className="muted small">statement total</span></div>
        </div>
        {off && <div className="note note-bad">The trips add up to {money(sum, true)} but the statement says {money(stated, true)}. That is {money(Math.abs(stated! - sum), true)} {sum > stated! ? "over" : "short"}. Check the rows against your statement before adding.</div>}
        <div className="scroll">
          <table className="tbl">
            <thead><tr>{COLS.map((c) => <th key={c.k} className={c.num ? "num" : undefined}>{c.label}</th>)}<th><span className="muted small">Row</span></th></tr></thead>
            <tbody>
              {trips.map((t, i) => (
                <tr key={i}>
                  {COLS.map((c) => (
                    <td key={c.k}>
                      <input className={c.num ? "num" : undefined} style={{ minWidth: c.w }} aria-label={`${c.label}, row ${i + 1}`} value={t[c.k]}
                        inputMode={c.num ? "decimal" : undefined} autoComplete="off" onChange={(e) => set(i, c.k, e.target.value)} />
                    </td>
                  ))}
                  <td><button type="button" className="link" onClick={() => setTrips(trips.filter((_, j) => j !== i))}>Take out</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {err && <div className="note note-bad" role="alert">{err}</div>}
        <div className="acts">
          <button type="button" className="btn btn-primary" disabled={state === "busy" || !trips.length} onClick={accept}>Add {trips.length} paid loads</button>
          <button type="button" className="btn" disabled={state === "busy"} onClick={reject}>Throw this file out</button>
          <a className="btn" href="#/inbox">Not now</a>
        </div>
      </section>
    </>
  );
}
