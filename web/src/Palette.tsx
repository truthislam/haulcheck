import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { sb } from "./supabase";
import { searchHelp } from "./lib/help";

// Ctrl K: pages, records (loads, drivers, trucks, contacts, invoices, pay) and help articles in one list.
type Hit = { kind: string; id: string; title: string; sub?: string };
type Row = { key: string; label: string; sub?: string; tag: string; icon: ReactNode; href: string; ask?: true };

const KIND: Record<string, [string, string]> = {
  load: ["Load", "loads"], carrier: ["Partner carrier", "carriers"], driver: ["Driver", "drivers"], truck: ["Truck", "fleet"], trailer: ["Trailer", "fleet"],
  customer: ["Contact", "customers"], location: ["Location", "locations"], invoice: ["Invoice", "invoices"], settlement: ["Driver pay", "settlements"],
};
const hrefFor = (h: Hit) =>
  h.kind === "load" ? "#/load?id=" + h.id
  : h.kind === "invoice" ? "#/invoice?id=" + h.id
  : h.kind === "settlement" ? "#/settlement?id=" + h.id
  : "#/rec?kind=" + h.kind + "&id=" + h.id;

const SVG = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
const CHAT = <><path d="M4 5h16v11H9l-5 4z" /><path d="M8 9h8M8 12h5" /></>;
const BOOK = <><path d="M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z" /><path d="M5 17a3 3 0 0 1 3-3h10" /></>;

export default function Palette({ org, tabs, icons, onClose, onAsk }: {
  org: string; tabs: [string, string][]; icons: Record<string, ReactNode>; onClose: () => void; onAsk: (prompt?: string) => void;
}) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [at, setAt] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const term = q.trim();

  useEffect(() => {
    if (term.length < 2) { setHits([]); setBusy(false); setErr(""); return; }
    let live = true;
    setBusy(true);
    const t = window.setTimeout(async () => {
      const { data, error } = await sb.rpc("global_search", { p_org: org, p_q: term, p_limit: 5 });
      if (!live) return;
      setBusy(false);
      setErr(error ? "Search is not working right now." : "");
      setHits(error ? [] : ((data as Hit[] | null) ?? []));
    }, 200);
    return () => { live = false; window.clearTimeout(t); };
  }, [org, term]);

  const rows = useMemo<Row[]>(() => {
    const low = term.toLowerCase();
    const pages: Row[] = tabs.filter(([, name]) => name.toLowerCase().includes(low))
      .map(([k, name]) => ({ key: "p" + k, label: name, tag: "Page", icon: icons[k], href: "#/" + k }));
    const data: Row[] = hits.map((h) => ({
      key: h.kind + h.id, label: h.title, sub: h.sub, tag: KIND[h.kind]?.[0] ?? h.kind,
      icon: icons[KIND[h.kind]?.[1] ?? "loads"], href: hrefFor(h),
    }));
    const help: Row[] = term.length < 2 ? [] : searchHelp(term).slice(0, 3)
      .map((a) => ({ key: "h" + a.id, label: a.title, tag: "Help", icon: BOOK, href: "#/help?a=" + a.id }));
    const ask: Row[] = term.length < 2 ? [] : [{ key: "ask", label: `Ask Co-Pilot: "${term}"`, tag: "Co-Pilot", icon: CHAT, href: "", ask: true }];
    return [...(term ? pages.slice(0, 4) : pages), ...data, ...help, ...ask];
  }, [term, tabs, icons, hits]);

  useEffect(() => { setAt(0); }, [term, hits]);
  useEffect(() => { list.current?.querySelector<HTMLElement>(`[data-i="${at}"]`)?.scrollIntoView({ block: "nearest" }); }, [at]);

  const pick = (r?: Row) => { if (!r) return; if (r.ask) { onAsk(term); return; } onClose(); location.hash = r.href; };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setAt((i) => Math.min(i + 1, rows.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); pick(rows[at]); }
  };

  return (
    <div className="pal" onClick={onClose}>
      <div className="pal-box" role="dialog" aria-modal="true" aria-label="Search" onClick={(e) => e.stopPropagation()}>
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey}
          placeholder="Search loads, drivers, trucks, invoices, help" aria-label="Search"
          role="combobox" aria-expanded="true" aria-controls="pal-list" aria-activedescendant={rows[at] ? "pal-" + at : undefined} />
        <ul id="pal-list" className="pal-list" role="listbox" ref={list}>
          {rows.map((r, i) => (
            <li key={r.key} role="option" id={"pal-" + i} aria-selected={i === at}>
              <button type="button" tabIndex={-1} data-i={i} className={i === at ? "on" : undefined}
                onMouseMove={() => setAt(i)} onClick={() => pick(r)}>
                <svg {...SVG}>{r.icon}</svg>
                <span className="pal-txt"><span>{r.label}</span>{r.sub && <small className="muted">{r.sub}</small>}</span>
                <small className="pal-tag">{r.tag}</small>
              </button>
            </li>
          ))}
          {busy && <li className="muted small" aria-live="polite">Searching</li>}
          {err && <li className="err small">{err}</li>}
          {!busy && !err && term.length >= 2 && !hits.length && <li className="muted small">Nothing matches "{term}". Try a load number, a broker ref, a PO, a name or a unit number.</li>}
          {!term && <li className="muted small">Type 2 letters or more to search loads, drivers, trucks and contacts.</li>}
        </ul>
      </div>
    </div>
  );
}
