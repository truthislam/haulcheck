import { useEffect, useState } from "react";
import type { DragEvent, FormEvent } from "react";
import { sb } from "../supabase";
import { ASSET_FIELDS, DRIVER_FIELDS, FUEL_FIELDS, LOAD_FIELDS, autoMap, buildFuelRows, cents, norm, parseCSV, parseDate, parseNum } from "../lib/csv";
import type { ColMap } from "../lib/csv";
import { COST_KINDS, fmtShort, label, money, today, weekStart } from "../lib/format";

type Say = (msg: string) => void;
const MAX = 30 * 1024 * 1024;

async function sha256(file: File) {
  const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function mimeOf(f: File) {
  if (/\.(csv|txt)$/i.test(f.name)) return "text/csv";
  if (/\.pdf$/i.test(f.name)) return "application/pdf";
  return f.type;
}

function Drop({ blurb, accept, multiple, busy, onFiles }: { blurb: string; accept: string; multiple?: boolean; busy: boolean; onFiles: (f: File[]) => void }) {
  const [over, setOver] = useState(false);
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); onFiles([...e.dataTransfer.files]); };
  if (busy) return <div className="skel" aria-label="Reading the file"><i /><i /><i /><i /></div>;
  return (
    <div className={"drop" + (over ? " over" : "")} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
      <p>{blurb}</p>
      <div className="drop-acts">
        <label className="btn">
          <input type="file" accept={accept} multiple={multiple} onChange={(e) => { onFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
          Choose a file
        </label>
      </div>
      <p className="muted small">Or drag the file onto this box.</p>
    </div>
  );
}

/* A file the server reads for us: a Relay statement or a rate confirmation. */
export type DocKind =
  | "relay_statement"
  | "rate_con"
  | "fuel_receipt"
  | "fuel_statement"
  | "expense_receipt"
  | "shop_invoice"
  | "compliance_doc"
  | "factoring_remittance";

const DOC_FOLDERS: Record<DocKind, string> = {
  rate_con: "ratecons",
  relay_statement: "statements",
  fuel_receipt: "fuel",
  fuel_statement: "fuel",
  expense_receipt: "expenses",
  shop_invoice: "maintenance",
  compliance_doc: "compliance",
  factoring_remittance: "factoring",
};

export function DocUpload({ org, kind, kinds, title, blurb, accept, ok, say }: { org: string; kind: DocKind; kinds?: [DocKind, string][]; title: string; blurb: string; accept: string; ok: RegExp; say: Say }) {
  const [pickedKind, setPickedKind] = useState<DocKind>(kind);
  const activeKind = kinds ? pickedKind : kind;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState(0);
  const [lastEx, setLastEx] = useState<{ id: string; kind: DocKind } | null>(null);
  const folder = DOC_FOLDERS[activeKind] || "documents";

  async function take(files: File[]) {
    if (!files.length) return;
    setBusy(true); setErr(""); setDone(0); setLastEx(null);
    let n = 0; const problems: string[] = [];
    for (const f of files) {
      if (!ok.test(f.name)) { problems.push(`"${f.name}" is not a kind of file we can read here.`); continue; }
      if (f.size > MAX) { problems.push(`"${f.name}" is bigger than 30 MB.`); continue; }
      try {
        const hash = await sha256(f), ext = (f.name.split(".").pop() || "bin").toLowerCase();
        const path = `${org}/${folder}/${crypto.randomUUID()}.${ext}`, mime = mimeOf(f);
        const up = await sb.storage.from("documents").upload(path, f, { contentType: mime });
        if (up.error) throw up.error;
        const q = await sb.rpc("queue_document", { p_org: org, p_kind: activeKind, p_storage_path: path, p_file_name: f.name, p_mime: mime, p_size: f.size, p_sha256: hash });
        if (q.error) { await sb.storage.from("documents").remove([path]); throw q.error; }
        if (q.data) {
          setLastEx({ id: String(q.data), kind: activeKind });
          await sb.functions.invoke("extract-ratecon", { body: { extraction_id: q.data } }).catch(() => null);
        }
        n++;
      } catch (e) {
        const msg = (e as { message?: string }).message ?? "";
        problems.push(/duplicate|already/i.test(msg) ? `"${f.name}" was already added before.` : `"${f.name}" could not be sent. ${msg}`);
      }
    }
    setBusy(false); setDone(n); setErr(problems.join(" "));
    if (n) say(n === 1 ? "File extracted and ready for review." : `${n} files extracted and ready for review.`);
  }

  return (
    <section className="sheet" aria-labelledby={"up-" + kind}>
      {title && <h2 id={"up-" + kind}>{title}</h2>}
      {kinds && (
        <div className="field" style={{ maxWidth: 320, marginBlockEnd: "var(--space-sm)" }}>
          <label htmlFor={"up-kind-" + kind}>Document type</label>
          <select id={"up-kind-" + kind} value={pickedKind} onChange={(e) => setPickedKind(e.target.value as DocKind)}>
            {kinds.map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
          </select>
        </div>
      )}
      {err && <div className="note note-bad" role="alert">{err}</div>}
      {done > 0 && (
        <div className="note">
          <span>{done === 1 ? "Extracted and ready to review." : `${done} files extracted and ready to review.`} Check it over before saving to your books.</span>
          <span className="acts">
            {done === 1 && lastEx && <a className="btn btn-primary" href={`#/review?id=${lastEx.id}&kind=${lastEx.kind}`}>Review now</a>}
            <a className="btn" href="#/inbox">Open the inbox</a>
          </span>
        </div>
      )}
      <Drop blurb={blurb} accept={accept} multiple busy={busy} onFiles={take} />
    </section>
  );
}

export function ScanDocButton({
  org, kind, kinds, title, blurb, label: btnLabel, say,
}: {
  org: string; kind: DocKind; kinds?: [DocKind, string][]; title: string; blurb: string; label: string; say: Say;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)}>{btnLabel}</button>
      {open && (
        <div className="pal" role="dialog" aria-modal="true" aria-label={title} onClick={() => setOpen(false)}>
          <div className="card" style={{ width: "min(620px, 100%)", maxHeight: "82vh", overflow: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div className="acts" style={{ justifyContent: "space-between", marginBlockEnd: "var(--space-xs)" }}>
              <strong>{title}</strong>
              <button type="button" className="btn" onClick={() => setOpen(false)}>Close</button>
            </div>
            <DocUpload
              org={org}
              kind={kind}
              kinds={kinds}
              title=""
              blurb={blurb}
              accept=".pdf,.jpg,.jpeg,.png,.heic,application/pdf,image/*"
              ok={/\.(pdf|jpe?g|png|heic)$/i}
              say={say}
            />
          </div>
        </div>
      )}
    </>
  );
}

const PROVIDERS: [string, string][] = [["efs", "EFS"], ["wex", "WEX"], ["comdata", "Comdata"], ["tcs", "TCS"], ["relay_payments", "Relay Payments"], ["other", "Another card"]];
const NUMS = ["gallons", "total", "discount"];

function applySavedFuelMap(headers: string[], baseMap: ColMap, saved: Record<string, string> | null): { map: ColMap; applied: boolean } {
  if (!saved || typeof saved !== "object") return { map: baseMap, applied: false };
  const next = { ...baseMap };
  let applied = false;
  for (const [field, hdrName] of Object.entries(saved)) {
    if (!(field in next)) continue;
    const idx = headers.findIndex((h) => h.trim().toLowerCase() === String(hdrName).trim().toLowerCase());
    if (idx >= 0) {
      next[field] = idx;
      applied = true;
    }
  }
  return { map: next, applied };
}

function FuelImport({ org, say }: { org: string; say: Say }) {
  const [draft, setDraft] = useState<{ name: string; headers: string[]; rows: string[][]; map: ColMap; remembered?: boolean } | null>(null);
  const [provider, setProvider] = useState("efs");
  const [savedMaps, setSavedMaps] = useState<Record<string, Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [last, setLast] = useState<{ n: number; dup: number; bad: number; week: string } | null>(null);

  useEffect(() => {
    sb.from("fuel_import_mappings").select("provider, mapping").eq("org_id", org).then(({ data }) => {
      if (!data) return;
      const rec: Record<string, Record<string, string>> = {};
      for (const r of data as { provider: string; mapping: Record<string, string> }[]) rec[r.provider] = r.mapping ?? {};
      setSavedMaps(rec);
    });
  }, [org]);

  function onProviderChange(nextProv: string) {
    setProvider(nextProv);
    if (draft) {
      const base = autoMap(FUEL_FIELDS, draft.headers);
      const { map, applied } = applySavedFuelMap(draft.headers, base, savedMaps[nextProv] ?? null);
      setDraft({ ...draft, map, remembered: applied });
    }
  }

  async function take(files: File[]) {
    const f = files[0];
    if (!f) return;
    setErr(""); setLast(null); setDraft(null);
    if (/\.pdf$/i.test(f.name)) return setErr("Fuel files need to be the CSV download, not a PDF. Look for Export or Download on your fuel card site.");
    setBusy(true);
    try {
      const rows = parseCSV(await f.text());
      if (rows.length < 2) setErr(`"${f.name}" has no rows under its heading line. Check it is the right download and try again.`);
      else {
        const base = autoMap(FUEL_FIELDS, rows[0]);
        const { map, applied } = applySavedFuelMap(rows[0], base, savedMaps[provider] ?? null);
        setDraft({ name: f.name, headers: rows[0], rows: rows.slice(1), map, remembered: applied });
      }
    } catch { setErr(`"${f.name}" could not be opened. Try downloading it again.`); }
    setBusy(false);
  }

  async function commit() {
    if (!draft) return;
    const r = buildFuelRows(draft.rows, draft.map);
    if (r.good.length > 5000) return setErr("This file has more than 5,000 fuel rows. Download a shorter date range and add it in parts.");
    setBusy(true); setErr("");
    const rows = r.good.map((g) => ({
      txn_id: g.txn || null, purchased_at: g.date + "T12:00:00Z", state: g.state, city: g.city || null, vendor: g.vendor || null,
      gallons: g.gallons, total_cents: g.total + g.discount, discount_cents: g.discount, unit: g.unit || null,
    }));
    const { data, error } = await sb.rpc("import_fuel_rows", { p_org: org, p_truck: null, p_provider: provider, p_rows: rows });
    if (error) { setBusy(false); return setErr(/truck/i.test(error.message) ? "Add your truck first, then add the fuel file. " + error.message : "The fuel rows could not be added. " + error.message); }
    const mappingToSave: Record<string, string> = {};
    for (const [field, idx] of Object.entries(draft.map)) {
      if (idx >= 0 && draft.headers[idx]) mappingToSave[field] = draft.headers[idx];
    }
    if (Object.keys(mappingToSave).length) {
      await sb.from("fuel_import_mappings").upsert({ org_id: org, provider, mapping: mappingToSave }, { onConflict: "org_id,provider" });
      setSavedMaps((prev) => ({ ...prev, [provider]: mappingToSave }));
    }
    setBusy(false);
    const res = data as { inserted: number; duplicates: number; invalid: { row: number; reason: string }[] };
    const latest = r.good.reduce((a, g) => (g.date > a ? g.date : a), r.good[0].date);
    setLast({ n: res.inserted, dup: res.duplicates + r.repeats, bad: r.bad.length + (res.invalid?.length ?? 0), week: weekStart(latest) });
    setDraft(null);
    const noTruck = (res.invalid ?? []).filter((x) => /truck/i.test(x.reason)).length;
    say(res.inserted ? `Added ${res.inserted} fuel rows.`
      : noTruck ? `None added. ${noTruck} rows did not match a truck. Pick the Truck column, or check the unit numbers match your trucks.`
      : res.duplicates ? "Nothing new. Those fuel rows were already on the books." : "None added. Check the rows that could not be read.");
  }

  let inner;
  if (draft && !busy) {
    const r = buildFuelRows(draft.rows, draft.map);
    const miss = FUEL_FIELDS.filter((f) => f.req && draft.map[f.k] < 0);
    const cols = FUEL_FIELDS.filter((f) => draft.map[f.k] >= 0);
    const cell = (g: (typeof r.good)[number], k: string) =>
      k === "total" || k === "discount" ? money(g[k], true) : k === "date" ? fmtShort(g.date) : String(g[k as keyof typeof g] ?? "");
    inner = (
      <>
        <p><b>{draft.name}</b>, {draft.rows.length} rows. {draft.remembered ? "Remembered column mapping applied." : "Check the columns were matched right, then add them."}</p>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="fuel-card">Which fuel card</label>
            <select id="fuel-card" value={provider} onChange={(e) => onProviderChange(e.target.value)}>
              {PROVIDERS.map(([k, n]) => <option key={k} value={k}>{n}</option>)}
            </select>
          </div>
          {FUEL_FIELDS.map((f) => (
            <div className="field" key={f.k}>
              <label htmlFor={"map-" + f.k}>{f.label}{f.req ? "" : " (optional)"}</label>
              <select id={"map-" + f.k} value={draft.map[f.k]} onChange={(e) => setDraft({ ...draft, map: { ...draft.map, [f.k]: +e.target.value } })}>
                <option value={-1}>Not in this file</option>
                {draft.headers.map((h, i) => <option key={i} value={i}>{h || "Column " + (i + 1)}</option>)}
              </select>
            </div>
          ))}
        </div>
        {err && <div className="note note-bad" role="alert">{err}</div>}
        {miss.length ? (
          <div className="note note-bad">Pick the column for {miss.map((f) => f.label.toLowerCase()).join(" and ")} to go on.</div>
        ) : (
          <>
            <div className="tally">
              <div><b>{r.good.length}</b><span className="muted small">ready to add</span></div>
              <div><b>{r.repeats}</b><span className="muted small">repeated in this file</span></div>
              <div><b>{r.bad.length}</b><span className="muted small">could not be read</span></div>
            </div>
            {r.good.length > 0 && (
              <>
                <div className="scroll">
                  <table className="tbl">
                    <thead><tr>{cols.map((f) => <th key={f.k} className={NUMS.includes(f.k) ? "num" : undefined}>{f.label}</th>)}</tr></thead>
                    <tbody>{r.good.slice(0, 5).map((g) => <tr key={g.line}>{cols.map((f) => <td key={f.k} className={NUMS.includes(f.k) ? "num" : undefined}>{cell(g, f.k)}</td>)}</tr>)}</tbody>
                  </table>
                </div>
                {r.good.length > 5 && <p className="muted small">Showing the first 5 of {r.good.length}.</p>}
              </>
            )}
            {r.bad.length > 0 && (
              <div>
                <h3>Rows left out</h3>
                <ul className="rows">{r.bad.slice(0, 8).map((b) => <li key={b.line}><span>Line {b.line}</span><span style={{ whiteSpace: "normal", textAlign: "end" }}>{b.why}</span></li>)}</ul>
                {r.bad.length > 8 && <p className="muted small">And {r.bad.length - 8} more.</p>}
              </div>
            )}
          </>
        )}
        <div className="acts">
          <button type="button" className="btn btn-primary" disabled={miss.length > 0 || !r.good.length} onClick={commit}>Add {r.good.length} fuel rows</button>
          <button type="button" className="btn" onClick={() => { setDraft(null); setErr(""); }}>Cancel</button>
        </div>
      </>
    );
  } else {
    inner = (
      <>
        {err && <div className="note note-bad" role="alert">{err}</div>}
        {last && (
          <div className="note">
            <span>Added {last.n} fuel rows{last.dup ? `, skipped ${last.dup} already on the books` : ""}{last.bad ? `, left out ${last.bad} that could not be read` : ""}.</span>
            <a className="btn" href={"#/money?w=" + last.week}>See the week</a>
          </div>
        )}
        <Drop blurb="The CSV export from your fuel card site. Any card works; you can fix the column match if we guess wrong." accept=".csv,.txt,text/csv" busy={busy} onFiles={take} />
      </>
    );
  }
  return <section className="sheet" aria-labelledby="imp-fuel"><h2 id="imp-fuel">Fuel card file</h2>{inner}</section>;
}

/* Bring over drivers, trucks and trailers, or past loads from a spreadsheet. */
const KINDS = {
  drivers: { name: "Drivers", fields: DRIVER_FIELDS, rpc: "import_drivers", noun: "drivers", dates: ["hire_date", "cdl_expires_on", "medical_expires_on"], nums: [] as string[] },
  assets: { name: "Trucks and trailers", fields: ASSET_FIELDS, rpc: "import_assets", noun: "trucks and trailers", dates: ["registration_expires_on", "insurance_expires_on"], nums: ["year", "odometer_miles"] },
  loads: { name: "Past loads", fields: LOAD_FIELDS, rpc: "import_loads", noun: "loads", dates: ["pickup_date", "delivery_date"], nums: ["loaded_miles", "weight_lbs"] },
} as const;
type Kind = keyof typeof KINDS;

function buildRecords(kind: Kind, rows: string[][], map: ColMap) {
  const K = KINDS[kind];
  const good: { line: number; rec: Record<string, unknown> }[] = [];
  const bad: { line: number; why: string }[] = [];
  rows.forEach((r, i) => {
    const line = i + 2;
    if (r.every((c) => !String(c ?? "").trim())) return;
    const rec: Record<string, unknown> = {};
    let why = "";
    for (const f of K.fields) {
      const ix = map[f.k];
      const raw = ix >= 0 ? String(r[ix] ?? "").trim() : "";
      if (!raw) { if (f.req) why ||= `${f.label} is empty.`; continue; }
      if ((K.dates as readonly string[]).includes(f.k)) {
        const d = parseDate(raw);
        if (!d) why ||= `${f.label} "${raw}" is not a date we can read.`; else rec[f.k] = d;
      } else if ((K.nums as readonly string[]).includes(f.k)) {
        const n = parseNum(raw);
        if (n == null) why ||= `${f.label} "${raw}" is not a number.`; else rec[f.k] = Math.round(n);
      } else if (f.k === "linehaul_cents") {
        const c = cents(raw);
        if (c == null || c < 0) why ||= `Rate "${raw}" is not a dollar amount.`; else rec[f.k] = c;
      } else if (f.k === "kind" || f.k === "employment_type") {
        rec[f.k] = norm(raw).replace(/ /g, "_");
      } else rec[f.k] = raw;
    }
    if (why) bad.push({ line, why }); else good.push({ line, rec });
  });
  return { good, bad };
}

function RecordImport({ org, say }: { org: string; say: Say }) {
  const [kind, setKind] = useState<Kind>("drivers");
  const [draft, setDraft] = useState<{ name: string; headers: string[]; rows: string[][]; map: ColMap } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [last, setLast] = useState<{ n: number; skipped: number; errors: { line: number; why: string }[] } | null>(null);
  const K = KINDS[kind];

  async function take(files: File[]) {
    const f = files[0];
    if (!f) return;
    setErr(""); setLast(null); setDraft(null);
    if (!/\.(csv|txt)$/i.test(f.name)) return setErr("Save the spreadsheet as CSV first (File, Save as, CSV), then add it here.");
    setBusy(true);
    try {
      const rows = parseCSV(await f.text());
      if (rows.length < 2) setErr(`"${f.name}" has no rows under its heading line.`);
      else setDraft({ name: f.name, headers: rows[0], rows: rows.slice(1), map: autoMap(K.fields, rows[0]) });
    } catch { setErr(`"${f.name}" could not be opened.`); }
    setBusy(false);
  }

  async function commit() {
    if (!draft) return;
    const r = buildRecords(kind, draft.rows, draft.map);
    if (r.good.length > 2000) return setErr("This file has more than 2,000 rows. Split it and add it in parts.");
    setBusy(true); setErr("");
    const { data, error } = await sb.rpc(K.rpc, { p_org: org, p_rows: r.good.map((g) => g.rec) });
    setBusy(false);
    if (error) return setErr(`The ${K.noun} could not be added. ${error.message}`);
    const res = data as { inserted: number; skipped: number; errors: { row: number; error: string }[] };
    const errors = [...r.bad, ...(res.errors ?? []).map((e) => ({ line: r.good[e.row - 1]?.line ?? e.row, why: e.error }))];
    setLast({ n: res.inserted, skipped: res.skipped, errors });
    setDraft(null);
    say(res.inserted ? `Added ${res.inserted} ${K.noun}.` : `No new ${K.noun} were added.`);
  }

  let inner;
  if (draft && !busy) {
    const r = buildRecords(kind, draft.rows, draft.map);
    const miss = K.fields.filter((f) => f.req && draft.map[f.k] < 0);
    const cols = K.fields.filter((f) => draft.map[f.k] >= 0);
    const cell = (g: Record<string, unknown>, k: string) => {
      const v = g[k];
      if (v == null) return "";
      if (k === "linehaul_cents") return money(v as number, true);
      if ((K.dates as readonly string[]).includes(k)) return fmtShort(v as string);
      return k === "kind" || k === "employment_type" ? label(String(v)) : String(v);
    };
    inner = (
      <>
        <p><b>{draft.name}</b>, {draft.rows.length} rows of {K.noun}. Check the columns were matched right, then add them.</p>
        <div className="form-grid">
          {K.fields.map((f) => (
            <div className="field" key={f.k}>
              <label htmlFor={"rmap-" + f.k}>{f.label}{f.req ? "" : " (optional)"}</label>
              <select id={"rmap-" + f.k} value={draft.map[f.k]} onChange={(e) => setDraft({ ...draft, map: { ...draft.map, [f.k]: +e.target.value } })}>
                <option value={-1}>Not in this file</option>
                {draft.headers.map((h, i) => <option key={i} value={i}>{h || "Column " + (i + 1)}</option>)}
              </select>
            </div>
          ))}
        </div>
        {err && <div className="note note-bad" role="alert">{err}</div>}
        {miss.length ? (
          <div className="note note-bad">Pick the column for {miss.map((f) => f.label.toLowerCase()).join(" and ")} to go on.</div>
        ) : (
          <>
            <div className="tally">
              <div><b>{r.good.length}</b><span className="muted small">ready to add</span></div>
              <div><b>{r.bad.length}</b><span className="muted small">could not be read</span></div>
            </div>
            {r.good.length > 0 && (
              <>
                <div className="scroll">
                  <table className="tbl">
                    <thead><tr>{cols.map((f) => <th key={f.k}>{f.label}</th>)}</tr></thead>
                    <tbody>{r.good.slice(0, 5).map((g) => <tr key={g.line}>{cols.map((f) => <td key={f.k}>{cell(g.rec, f.k)}</td>)}</tr>)}</tbody>
                  </table>
                </div>
                {r.good.length > 5 && <p className="muted small">Showing the first 5 of {r.good.length}.</p>}
              </>
            )}
            {r.bad.length > 0 && (
              <div>
                <h3>Rows left out</h3>
                <ul className="rows">{r.bad.slice(0, 8).map((b) => <li key={b.line}><span>Line {b.line}</span><span style={{ whiteSpace: "normal", textAlign: "end" }}>{b.why}</span></li>)}</ul>
                {r.bad.length > 8 && <p className="muted small">And {r.bad.length - 8} more.</p>}
              </div>
            )}
          </>
        )}
        <div className="acts">
          <button type="button" className="btn btn-primary" disabled={miss.length > 0 || !r.good.length} onClick={commit}>Add {r.good.length} {K.noun}</button>
          <button type="button" className="btn" onClick={() => { setDraft(null); setErr(""); }}>Cancel</button>
        </div>
      </>
    );
  } else {
    inner = (
      <>
        <div className="field">
          <label htmlFor="rec-kind">What is in the file</label>
          <select id="rec-kind" value={kind} onChange={(e) => { setKind(e.target.value as Kind); setLast(null); setErr(""); }}>
            {(Object.keys(KINDS) as Kind[]).map((k) => <option key={k} value={k}>{KINDS[k].name}</option>)}
          </select>
        </div>
        {err && <div className="note note-bad" role="alert">{err}</div>}
        {last && (
          <div className="note">
            <span>Added {last.n} {K.noun}{last.skipped ? `, skipped ${last.skipped} already here` : ""}{last.errors.length ? `, left out ${last.errors.length}` : ""}.</span>
          </div>
        )}
        {last && last.errors.length > 0 && (
          <ul className="rows">{last.errors.slice(0, 8).map((b, i) => <li key={i}><span>Line {b.line}</span><span style={{ whiteSpace: "normal", textAlign: "end" }}>{b.why}</span></li>)}</ul>
        )}
        <Drop blurb="A CSV from your old system or spreadsheet. We match the columns; you check them before anything is added." accept=".csv,.txt,text/csv" busy={busy} onFiles={take} />
      </>
    );
  }
  return <section className="sheet" aria-labelledby="imp-rec"><h2 id="imp-rec">Drivers, trucks or loads from a spreadsheet</h2>{inner}</section>;
}

function AddCost({ org, say }: { org: string; say: Say }) {
  const [date, setDate] = useState(today());
  const [cat, setCat] = useState(COST_KINDS[0]);
  const [amt, setAmt] = useState("");
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const c = cents(amt);
    if (!c || c <= 0) return setErr("Type the amount in dollars, like 250 or 249.99.");
    setBusy(true); setErr("");
    const { error } = await sb.from("expenses").insert({ org_id: org, category: cat, description: note.trim() || null, amount_cents: c, spent_on: date });
    setBusy(false);
    if (error) return setErr("The cost could not be added. " + error.message);
    setAmt(""); setNote("");
    say(`Added ${money(c, true)} for ${label(cat).toLowerCase()}.`);
  }

  return (
    <section className="sheet" aria-labelledby="cost">
      <div><h2 id="cost">Add a cost by hand</h2><p className="muted small">For what no file covers: insurance, a repair, the truck payment.</p></div>
      {err && <div className="note note-bad" role="alert">{err}</div>}
      <form className="form-grid" onSubmit={submit}>
        <div className="field"><label htmlFor="c-date">Date</label><input id="c-date" type="date" value={date} max={today()} required onChange={(e) => setDate(e.target.value)} /></div>
        <div className="field"><label htmlFor="c-cat">What it was</label><select id="c-cat" value={cat} onChange={(e) => setCat(e.target.value)}>{COST_KINDS.map((k) => <option key={k} value={k}>{label(k)}</option>)}</select></div>
        <div className="field"><label htmlFor="c-amt">Amount in dollars</label><input id="c-amt" type="text" inputMode="decimal" autoComplete="off" placeholder="0.00" required value={amt} onChange={(e) => setAmt(e.target.value)} /></div>
        <div className="field"><label htmlFor="c-note">Note (optional)</label><input id="c-note" type="text" autoComplete="off" value={note} onChange={(e) => setNote(e.target.value)} /></div>
        <div><button type="submit" className="btn" disabled={busy}>Add cost</button></div>
      </form>
    </section>
  );
}

export default function Import({ org, say }: { org: string; say: Say }) {
  return (
    <>
      <div className="head"><div><h1>Add files</h1><p className="muted">Drop rate confirmations, fuel card exports, receipts, or spreadsheets. We extract the fields for review.</p></div></div>
      <DocUpload org={org} kind="rate_con" title="Rate confirmation (Broker load)" say={say} accept=".pdf,.jpg,.jpeg,.png,.heic,application/pdf,image/*" ok={/\.(pdf|jpe?g|png|heic)$/i}
        blurb="For broker loads. Add the rate confirmation as a PDF or a photo and the load is filled in for you to check." />
      <FuelImport org={org} say={say} />
      <RecordImport org={org} say={say} />
      <DocUpload
        org={org}
        kind="fuel_receipt"
        kinds={[
          ["fuel_receipt", "Fuel receipt (photo or PDF)"],
          ["fuel_statement", "Fuel card statement (PDF)"],
          ["shop_invoice", "Shop / repair invoice"],
          ["expense_receipt", "Lumper / Scale / Expense receipt"],
          ["compliance_doc", "CDL / Medical Card / Registration / COI"],
          ["factoring_remittance", "Factoring remittance statement"],
        ]}
        title="Scan other paperwork (AI extraction)"
        say={say}
        accept=".pdf,.jpg,.jpeg,.png,.heic,application/pdf,image/*"
        ok={/\.(pdf|jpe?g|png|heic)$/i}
        blurb="Drop any receipt, repair bill, CDL/medical card, or factoring remittance. AI extracts every field into Inbox for one-click posting."
      />
      <AddCost org={org} say={say} />
      <DocUpload org={org} kind="relay_statement" title="Amazon Relay statement (optional)" say={say} accept=".csv,.txt,.pdf,text/csv,application/pdf" ok={/\.(csv|txt|pdf)$/i}
        blurb="Optional: download your payment statement from Relay yourself and drop it here to create paid Relay loads." />
    </>
  );
}
