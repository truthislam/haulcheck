import { useEffect, useMemo, useRef, useState } from "react";
import { ARTICLES, GROUPS, searchHelp } from "../lib/help";

/* Help Center: short how-tos, searchable, with Ask Haulcheck for anything not covered. */
export default function Help({ open, onAsk }: { open: string | null; onAsk: () => void }) {
  const [q, setQ] = useState("");
  const found = useMemo(() => searchHelp(q), [q]);
  const art = open ? ARTICLES.find((a) => a.id === open) : undefined;
  const h1 = useRef<HTMLHeadingElement>(null);
  useEffect(() => { h1.current?.focus(); }, [open]);

  if (art) {
    return (
      <>
        <div className="head">
          <div><p className="muted small"><a href="#/help">Help</a> · {art.group}</p><h1 ref={h1} tabIndex={-1}>{art.title}</h1></div>
          <button type="button" className="btn" onClick={onAsk}>Ask Haulcheck</button>
        </div>
        <section className="card help-art">
          {art.body.map((p, i) => <p key={i}>{p}</p>)}
          {art.link && <p><a className="btn btn-primary" href={art.link[1]}>{art.link[0]}</a></p>}
        </section>
        <p className="muted small">Still stuck? <button type="button" className="link" onClick={onAsk}>Ask Haulcheck</button> or <a href="#/help">see all help</a>.</p>
      </>
    );
  }

  const term = q.trim();
  return (
    <>
      <div className="head">
        <div><h1 ref={h1} tabIndex={-1}>Help</h1><p className="muted">Short how-tos for the office and the driver's phone.</p></div>
        <button type="button" className="btn btn-primary" onClick={onAsk}>Ask Haulcheck</button>
      </div>
      <div className="field">
        <label htmlFor="help-q">Search help</label>
        <input id="help-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Example: bill a load, IFTA, driver pay" />
      </div>
      {term ? (
        <section className="card">
          <h2 className="small muted">{found.length ? `${found.length} ${found.length === 1 ? "article" : "articles"}` : "No article matches"}</h2>
          {found.length ? <ul className="help-list">{found.map((a) => <li key={a.id}><a href={"#/help?a=" + a.id}>{a.title}</a><span className="muted small">{a.group}</span></li>)}</ul>
            : <p>Try other words, or <button type="button" className="link" onClick={onAsk}>ask Haulcheck</button>.</p>}
        </section>
      ) : (
        <div className="help-grid">
          {GROUPS.map((g) => (
            <section key={g} className="card">
              <h2>{g}</h2>
              <ul className="help-list">
                {ARTICLES.filter((a) => a.group === g).map((a) => <li key={a.id}><a href={"#/help?a=" + a.id}>{a.title}</a></li>)}
              </ul>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
