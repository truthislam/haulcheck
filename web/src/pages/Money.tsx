import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { sb } from "../supabase";
import { addDays, dow, fmtDay, fmtShort, label, money, num, today, weekStart } from "../lib/format";

type Cat = { direction: "in" | "out"; category: string; amount_cents: number };
type Summary = {
  money_in_cents: number; money_out_cents: number; profit_cents: number;
  miles: number | null; loads: number;
  cost_per_mile_cents: number | null; income_per_mile_cents: number | null;
  tax_set_aside_pct: number;
  by_category: Cat[] | null; by_day: { day: string; in_cents: number; out_cents: number }[] | null;
};
type Trip = { day: string; amount: number; ref: string; miles: number | null };
type Key = "profit" | "in" | "out" | "cpm" | "ppm" | "miles" | "aside";

const Chevron = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
const isDate = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
const v = (name: string, val: number | string) => ({ [name]: val }) as CSSProperties;

export default function Money({ org, week, canSetTax, say }: { org: string; week: string | null; canSetTax: boolean; say: (msg: string) => void }) {
  const now = today(), cur = weekStart(now);
  const ws = weekStart(isDate(week) && week <= now ? week : now), we = addDays(ws, 6), isNow = ws === cur;

  const [m, setM] = useState<Summary | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [any, setAny] = useState(true);
  const [err, setErr] = useState("");
  const [explain, setExplain] = useState<Key | "">("");
  const [pct, setPct] = useState(25);
  const saveT = useRef<number>();

  useEffect(() => {
    let live = true;
    setM(null); setErr(""); setExplain("");
    (async () => {
      const [s, led] = await Promise.all([
        sb.rpc("money_summary", { p_org: org, p_from: ws, p_to: we }),
        sb.from("money_ledger").select("day, amount_cents, load_id").eq("org_id", org).eq("direction", "in").gte("day", ws).lte("day", we).order("day"),
      ]);
      if (!live) return;
      if (s.error) return setErr(s.error.message);
      const sum = s.data as Summary;
      const rows = (led.data ?? []) as { day: string; amount_cents: number; load_id: string }[];
      let info = new Map<string, { load_number: string; customer_ref: string | null; loaded_miles: number | null }>();
      if (rows.length) {
        const l = await sb.from("loads").select("id, load_number, customer_ref, loaded_miles").in("id", rows.map((r) => r.load_id));
        info = new Map((l.data ?? []).map((x) => [x.id as string, x as never]));
      }
      let has = rows.length > 0 || sum.money_out_cents !== 0;
      if (!has) {
        const one = await sb.from("money_ledger").select("day").eq("org_id", org).limit(1);
        has = (one.data ?? []).length > 0;
      }
      if (!live) return;
      setTrips(rows.map((r) => {
        const i = info.get(r.load_id);
        return { day: r.day, amount: Number(r.amount_cents), ref: i?.customer_ref || i?.load_number || "Load", miles: i?.loaded_miles == null ? null : Number(i.loaded_miles) };
      }));
      setAny(has); setM(sum); setPct(Math.round(Number(sum.tax_set_aside_pct) * 100));
    })();
    return () => { live = false; };
  }, [org, ws, we]);

  function changePct(n: number) {
    setPct(n);
    window.clearTimeout(saveT.current);
    saveT.current = window.setTimeout(async () => {
      const { error } = await sb.rpc("set_tax_set_aside", { p_org: org, p_pct: n / 100 });
      say(error ? "That share could not be saved. Try again." : `Saved. ${n}% of profit goes aside for taxes.`);
    }, 700);
  }

  const head = (
    <div className="head">
      <div>
        <h1>{isNow ? "This week" : "Week of " + fmtShort(ws)}</h1>
        <p className="muted">{fmtDay(ws)} to {fmtDay(we)}</p>
      </div>
      <div className="stepper">
        {!isNow && <a className="btn" href="#/money">Back to now</a>}
        <a className="btn btn-icon" href={"#/money?w=" + addDays(ws, -7)} aria-label="Earlier week"><Chevron d="M14 6l-6 6 6 6" /></a>
        {isNow
          ? <span className="btn btn-icon" aria-disabled="true"><Chevron d="M10 6l6 6-6 6" /></span>
          : <a className="btn btn-icon" href={"#/money?w=" + addDays(ws, 7)} aria-label="Later week"><Chevron d="M10 6l6 6-6 6" /></a>}
      </div>
    </div>
  );

  if (err) return <>{head}<p className="note note-bad" role="alert">The numbers could not be loaded. {err}</p></>;
  if (!m) return <>{head}<section className="sheet"><div className="skel" aria-label="Loading the week"><i /><i /><i /><i /></div></section></>;

  const moneyIn = Number(m.money_in_cents), out = Number(m.money_out_cents), profit = Number(m.profit_cents);
  const miles = Number(m.miles ?? 0);
  if (!any) return <>{head}<section className="sheet"><div className="empty"><h2>No numbers yet</h2><p className="muted">Add your broker loads, rate confirmations, or fuel card file. This page fills itself from them.</p><a className="btn btn-primary" href="#/import">Add a file</a></div></section></>;
  if (!moneyIn && !out) return <>{head}<section className="sheet"><div className="empty"><h2>Nothing on the books for this week</h2><p className="muted">No pay, fuel or costs have a date in this week yet.</p><a className="btn" href="#/import">Add a file</a></div></section></>;

  const cats = (m.by_category ?? []).filter((c) => c.direction === "out").map((c) => [c.category, Number(c.amount_cents)] as const).sort((a, b) => b[1] - a[1]);
  const setAside = profit > 0 ? Math.round((profit * pct) / 100) : 0;
  const segs: { cls: string; name: string; v: number }[] = cats.slice(0, 4).map(([k, val], i) => ({ cls: "c" + (i + 1), name: label(k), v: val }));
  const rest = cats.slice(4).reduce((a, c) => a + c[1], 0);
  if (rest) segs.push({ cls: "c5", name: "Everything else", v: rest });
  if (profit > 0) {
    if (setAside) segs.push({ cls: "ctax", name: "Put aside for taxes", v: setAside });
    segs.push({ cls: "ckeep", name: "Yours to keep", v: profit - setAside });
  }
  const base = profit > 0 ? moneyIn : out || 1;
  const share = (x: number) => Math.round((x / base) * 100);
  const perMile = (c: number | null) => (c == null ? "No miles yet" : money(Math.round(Number(c)), true));

  const days = [...Array(7)].map((_, i) => {
    const d = addDays(ws, i), hit = (m.by_day ?? []).find((x) => x.day === d);
    return { d, i: Number(hit?.in_cents ?? 0), o: Number(hit?.out_cents ?? 0) };
  });
  const peak = Math.max(1, ...days.map((x) => Math.max(x.i, x.o)));

  const R = (a: ReactNode, b: ReactNode, total = false, key?: string | number) => <li key={key ?? String(a)} className={total ? "total" : undefined}><span>{a}</span><span>{b}</span></li>;
  function math(k: Key): [string, ReactNode[]] {
    switch (k) {
      case "profit": return ["How profit was worked out", [R("Money in", money(moneyIn, true)), R("Money out", "−" + money(out, true)), R("Profit", money(profit, true), true)]];
      case "in": return ["Every dollar that came in", [...trips.map((t, i) => R(`${fmtShort(t.day)}, ${t.ref}`, money(t.amount, true), false, i)), R("Money in", money(moneyIn, true), true)]];
      case "out": return ["Every dollar that went out", [...cats.map(([c, val]) => R(label(c), money(val, true), false, c)), R("Money out", money(out, true), true)]];
      case "cpm": return ["How cost per mile was worked out", [R("Money out", money(out, true)), R("Miles driven", num(miles)), R("Money out divided by miles", perMile(m!.cost_per_mile_cents), true)]];
      case "ppm": return ["How pay per mile was worked out", [R("Money in", money(moneyIn, true)), R("Miles driven", num(miles)), R("Money in divided by miles", perMile(m!.income_per_mile_cents), true)]];
      case "miles": return ["Miles on the books", [...trips.map((t, i) => R(`${fmtShort(t.day)}, ${t.ref}`, t.miles == null ? "No miles" : num(t.miles), false, i)), R("Miles driven", num(miles), true)]];
      case "aside": return ["How the tax set-aside was worked out", [R("Profit", money(profit, true)), R("Your set-aside share", pct + "%"), R("Put aside", money(setAside, true), true)]];
    }
  }
  const mx = explain ? math(explain) : null;
  const tap = (k: Key) => ({ type: "button" as const, className: "fig-btn", "aria-expanded": explain === k, "aria-controls": "math", onClick: () => setExplain(explain === k ? "" : k) });
  const stat = (k: Key, name: string, val: string) => <button {...tap(k)}><span className="fig-label">{name}</span><span className="fig">{val}</span></button>;

  return (
    <>
      {head}
      <section className="sheet" aria-labelledby="wk">
        <div className="week-top">
          <h2 id="wk" className="fig-label">{profit >= 0 ? "You made" : "You are down"}</h2>
          <button {...tap("profit")}><span className={"profit" + (profit < 0 ? " neg" : "")}>{money(profit)}</span></button>
          <p className="lede">
            {profit >= 0
              ? `That is what is left this week after ${money(out)} of costs came out of ${money(moneyIn)} of pay.`
              : `Costs of ${money(out)} were more than the ${money(moneyIn)} of pay that came in.`}
          </p>
        </div>
        <div>
          <h3>{profit > 0 ? "Where each dollar of pay goes" : "Where the money went"}</h3>
          <div className="bar" role="img" aria-label={segs.map((s) => `${s.name} ${share(s.v)} cents`).join(", ")} style={{ marginBlock: "12px 4px" }}>
            {segs.map((s) => <span key={s.cls} className={s.cls} style={v("--w", Math.max(s.v, 1))} />)}
          </div>
          <ul className="legend">
            {segs.map((s) => <li key={s.cls}><i className={s.cls} /><span>{s.name}</span><b>{money(s.v)}</b><small>{share(s.v)} cents of each dollar{profit > 0 ? "" : " spent"}</small></li>)}
          </ul>
        </div>
        <div className="stats">
          {stat("in", "Money in", money(moneyIn))}
          {stat("out", "Money out", money(out))}
          {stat("cpm", "Cost per mile", m.cost_per_mile_cents == null ? "No miles" : money(Math.round(Number(m.cost_per_mile_cents)), true))}
          {stat("ppm", "Pay per mile", m.income_per_mile_cents == null ? "No miles" : money(Math.round(Number(m.income_per_mile_cents)), true))}
          {stat("miles", "Miles", num(miles))}
          <div className="fig-btn" style={{ cursor: "default" }}><span className="fig-label">Trips</span><span className="fig">{m.loads}</span></div>
        </div>
        <div className="math" id="math" aria-live="polite">
          {mx
            ? <><div className="math-head"><h3>{mx[0]}</h3><button type="button" className="link" onClick={() => setExplain("")}>Close</button></div><ul className="rows">{mx[1]}</ul></>
            : <p className="muted small">Tap any number to see how it was worked out.</p>}
        </div>
      </section>
      <div className="cols cols-2">
        <section className="sheet" aria-labelledby="dy">
          <h2 id="dy">Day by day</h2>
          <div className="days">
            {days.map((x) => (
              <div key={x.d} className="day" role="img" aria-label={`${fmtDay(x.d)}: ${money(x.i)} in, ${money(x.o)} out`}>
                <div className="day-bars">
                  <span className="d-in" style={v("--v", (x.i / peak).toFixed(3))} />
                  <span className="d-out" style={v("--v", (x.o / peak).toFixed(3))} />
                </div>
                {dow(x.d)}
              </div>
            ))}
          </div>
          <div className="key"><span><i className="d-in" />Money in</span><span><i className="d-out" />Money out</span></div>
        </section>
        <section className="sheet" aria-labelledby="tx">
          <div>
            <h2 id="tx">Put aside for taxes</h2>
            <p className="muted small">Nobody takes tax out of your pay. Move this much to savings each week so the bill is not a surprise.</p>
          </div>
          <button {...tap("aside")}>
            <span className="aside-fig">{money(setAside)}</span>
            <span className="fig-label">{profit > 0 ? "from this week" : "nothing this week, there was no profit"}</span>
          </button>
          <div className="field">
            <div className="range-row"><label htmlFor="taxpct">Share of profit to put aside</label><output htmlFor="taxpct" className="num">{pct}%</output></div>
            <input type="range" id="taxpct" min={0} max={50} step={1} value={Math.min(pct, 50)} disabled={!canSetTax} onChange={(e) => changePct(+e.target.value)} />
            <span className="hint">{canSetTax ? "It starts at 25%. Ask your tax preparer what share fits you." : "Only the owner can change this share."}</span>
          </div>
        </section>
      </div>
    </>
  );
}
