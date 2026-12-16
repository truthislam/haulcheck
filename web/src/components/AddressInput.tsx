import { useEffect, useRef, useState } from "react";
import { sb } from "../supabase";

export type AddrVal = { line1?: string; city?: string; state?: string; zip?: string };
export type PlaceSuggestion = {
  source: "saved" | "geo";
  id?: string;
  name?: string;
  address: AddrVal;
  lat?: number | null;
  lng?: number | null;
  geofence_m?: number | null;
  contact_name?: string | null;
  contact_phone?: string | null;
  hours?: string | null;
  label: string;
};

type Props = {
  org: string;
  value: string;
  placeholder?: string;
  ariaLabel?: string;
  onTextChange: (text: string) => void;
  onSelect: (place: PlaceSuggestion) => void;
};

export default function AddressInput({ org, value, placeholder, ariaLabel, onTextChange, onSelect }: Props) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PlaceSuggestion[]>([]);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const reqId = useRef(0);

  useEffect(() => {
    const q = value.trim();
    if (q.length < 2 || !open) { setItems([]); return; }
    const id = ++reqId.current;
    const t = window.setTimeout(async () => {
      setBusy(true);
      const { data } = await sb.functions.invoke("route-geometry", {
        body: { org_id: org, action: "autocomplete", query: q },
      });
      if (reqId.current !== id) return;
      setBusy(false);
      setItems(Array.isArray(data?.suggestions) ? data.suggestions : []);
    }, 180);
    return () => window.clearTimeout(t);
  }, [org, value, open]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  return (
    <div className="addr-ac" ref={boxRef}>
      <input
        value={value}
        placeholder={placeholder || "Search saved facility or city / street address"}
        aria-label={ariaLabel}
        autoComplete="off"
        onFocus={() => setOpen(true)}
        onChange={(e) => { onTextChange(e.target.value); setOpen(true); }}
      />
      {open && (busy || items.length > 0) && (
        <ul className="addr-menu" role="listbox">
          {busy && !items.length && <li className="muted small">Searching addresses...</li>}
          {items.map((it, idx) => (
            <li key={idx}>
              <button
                type="button"
                onClick={() => { onSelect(it); setOpen(false); }}
              >
                <span className={`ac-tag ${it.source === "saved" ? "ok" : ""}`}>
                  {it.source === "saved" ? "Saved" : "Map"}
                </span>
                <span className="ac-lbl">{it.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
