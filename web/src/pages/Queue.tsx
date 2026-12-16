import { useEffect, useState } from "react";
import { sb } from "../supabase";

type Ex = {
  id: string; kind: string; status: string; error: string | null; created_at: string;
  documents: { file_name: string | null } | null;
};
const VIEWS: [string, string, string[]][] = [
  ["todo", "Needs you", ["needs_review", "failed"]],
  ["reading", "Being read", ["queued", "processing"]],
  ["done", "Done", ["accepted", "rejected"]],
];
const KIND: Record<string, string> = {
  relay_statement: "Relay statement",
  rate_con: "Rate confirmation",
  fuel_receipt: "Fuel receipt",
  fuel_statement: "Fuel statement",
  expense_receipt: "Expense receipt",
  shop_invoice: "Shop / repair invoice",
  compliance_doc: "Compliance document",
  factoring_remittance: "Factoring remittance",
};
const when = (s: string) => new Date(s).toLocaleDateString("en-US", { month: "short", day: "numeric" });

function about(r: Ex) {
  const k = KIND[r.kind] ?? "File", d = when(r.created_at);
  if (r.status === "needs_review") return `${k}, added ${d}. It has been read and is ready for you to check.`;
  if (r.status === "failed") return `${k}, added ${d}. It could not be read${r.error ? ": " + r.error : "."} Try adding a clearer copy.`;
  if (r.status === "accepted") return `${k}, added ${d}. On the books.`;
  if (r.status === "rejected") return `${k}, added ${d}. Thrown out, nothing was added.`;
  return `${k}, added ${d}. Being read now, usually a minute or two.`;
}

/* The inbox: only the files that need a look. */
export default function Queue({ org, onCount }: { org: string; onCount?: (n: number) => void }) {
  const [view, setView] = useState("todo");
  const [rows, setRows] = useState<Ex[] | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [err, setErr] = useState("");

  useEffect(() => {
    let live = true;
    async function load() {
      const statuses = VIEWS.find((v) => v[0] === view)![2];
      const [list, all] = await Promise.all([
        sb.from("document_extractions").select("id, kind, status, error, created_at, documents(file_name)")
          .eq("org_id", org).in("status", statuses).order("created_at", { ascending: false }).limit(100),
        sb.from("document_extractions").select("status").eq("org_id", org).in("status", ["needs_review", "failed", "queued", "processing"]),
      ]);
      if (!live) return;
      const e = list.error || all.error;
      if (e) return setErr("The inbox could not be loaded. " + e.message);
      setErr("");
      setRows(list.data as unknown as Ex[]);
      const c: Record<string, number> = {};
      for (const r of all.data as { status: string }[]) {
        const v = VIEWS.find((x) => x[2].includes(r.status))![0];
        c[v] = (c[v] ?? 0) + 1;
      }
      setCounts(c);
      onCount?.(c.todo ?? 0);
    }
    setRows(null);
    load();
    const t = setInterval(load, 10000); // the reader runs every minute; light polling is enough
    return () => { live = false; clearInterval(t); };
  }, [org, view]);

  return (
    <>
      <div className="head"><div><h1>Inbox</h1><p className="muted">Only the things that need you.</p></div></div>
      <div className="filters" role="group" aria-label="Which files to show">
        {VIEWS.map(([k, name]) => (
          <button key={k} type="button" className="chip" aria-current={k === view ? "true" : undefined} onClick={() => setView(k)}>
            {name}{counts[k] ? ` (${counts[k]})` : ""}
          </button>
        ))}
      </div>
      {err && <div className="note note-bad" role="alert">{err}</div>}
      {rows === null ? (
        !err && <div className="skel" aria-label="Loading the inbox"><i /><i /><i /></div>
      ) : rows.length === 0 ? (
        view === "todo" ? (
          <div className="empty"><h2>Nothing needs you</h2><p className="muted">When a file needs a look or a deadline is close, it shows up here.</p><a className="btn" href="#/import">Add a file</a></div>
        ) : (
          <div className="empty"><h2>{view === "reading" ? "Nothing is being read" : "Nothing done yet"}</h2><p className="muted">{view === "reading" ? "Files you add show here while they are read." : "Files you have checked show here."}</p></div>
        )
      ) : (
        <ul className="inbox">
          {rows.map((r) => (
            <li className="item" key={r.id}>
              <div><h2>{r.documents?.file_name ?? KIND[r.kind] ?? "File"}</h2><p>{about(r)}</p></div>
              <div className="item-acts">
                {r.status === "needs_review" && <a className="btn btn-primary" href={`#/review?id=${r.id}&kind=${r.kind}`}>Check it</a>}
                {r.status === "failed" && <a className="btn" href="#/import">Add it again</a>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
