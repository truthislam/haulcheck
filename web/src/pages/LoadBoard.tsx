import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { money, today } from "../lib/format";
import type { PermMap } from "../lib/permissions";
import { IconArrowRight, IconPlus, IconSearch, StatusPill } from "../components/Icons";

type PostedLoad = {
  external_id: string;
  origin_city: string;
  origin_state: string;
  dest_city: string;
  dest_state: string;
  equipment_type: string;
  loaded_miles: number;
  weight_lbs: number | null;
  rate_cents: number;
  broker_name: string;
  broker_mc: string | null;
  pickup_date: string;
};

type SavedSearch = {
  id: string;
  name: string;
  origin_state: string | null;
  dest_state: string | null;
  equipment_type: string | null;
  min_rate_cents: number | null;
  max_deadhead_miles: number | null;
};

export default function LoadBoard({ org, perms, say }: { org: string; perms: PermMap; say: (m: string) => void }) {
  const [originState, setOriginState] = useState("");
  const [destState, setDestState] = useState("");
  const [eqType, setEqType] = useState("");
  const [minRate, setMinRate] = useState("");
  const [searchName, setSearchName] = useState("");
  const [saved, setSaved] = useState<SavedSearch[]>([]);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [results, setResults] = useState<PostedLoad[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const loadMeta = useCallback(async () => {
    const [sRes, iRes] = await Promise.all([
      sb.from("load_board_searches").select("id, name, origin_state, dest_state, equipment_type, min_rate_cents, max_deadhead_miles").eq("org_id", org).order("created_at", { ascending: false }),
      sb.rpc("integration_status", { p_org: org }),
    ]);
    if (!sRes.error && sRes.data) setSaved(sRes.data as SavedSearch[]);
    if (!iRes.error && Array.isArray(iRes.data)) {
      const ts = (iRes.data as { provider: string; connected: boolean }[]).find((x) => x.provider === "truckstop");
      setConnected(!!ts?.connected);
    }
  }, [org]);

  useEffect(() => { loadMeta(); }, [loadMeta]);

  async function runSearch(e?: React.FormEvent) {
    e?.preventDefault();
    setBusy(true); setErr("");
    const { data, error } = await sb.functions.invoke("integrations-sync", {
      body: {
        org_id: org,
        provider: "truckstop",
        action: "search_loads",
        origin_state: originState.trim().toUpperCase() || null,
        dest_state: destState.trim().toUpperCase() || null,
        equipment_type: eqType || null,
      },
    });
    setBusy(false);
    if (error) return setErr(error.message);
    if (data?.unconfigured) {
      setErr(data.error || "Connect Truckstop in Settings → Integrations first.");
      setResults([]);
      return;
    }
    const minC = Math.round((parseFloat(minRate || "0") || 0) * 100);
    const list = ((data?.loads ?? []) as PostedLoad[]).filter((l) => !minC || l.rate_cents >= minC);
    setResults(list);
  }

  async function saveFilter() {
    const nm = searchName.trim() || [originState.toUpperCase() || "Any", "→", destState.toUpperCase() || "Any", eqType || ""].filter(Boolean).join(" ");
    const minC = minRate.trim() ? Math.round(parseFloat(minRate) * 100) : null;
    const { error } = await sb.from("load_board_searches").insert({
      org_id: org,
      name: nm,
      origin_state: originState.trim().toUpperCase() || null,
      dest_state: destState.trim().toUpperCase() || null,
      equipment_type: eqType || null,
      min_rate_cents: minC,
    });
    if (error) return setErr(error.message);
    setSearchName("");
    say("Saved load board search.");
    loadMeta();
  }

  async function removeSaved(id: string) {
    await sb.from("load_board_searches").delete().eq("id", id);
    loadMeta();
  }

  async function importLoad(l: PostedLoad) {
    if (!perms.edit_loads) return setErr("You do not have permission to create loads.");
    setBusy(true); setErr("");
    const custName = l.broker_name;
    let customerId: string | null = null;
    const found = await sb.from("customers").select("id").eq("org_id", org).ilike("name", custName).is("archived_at", null).limit(1).maybeSingle();
    if (found.data?.id) customerId = (found.data as { id: string }).id;
    else {
      const ins = await sb.from("customers").insert({ org_id: org, name: custName, mc_number: l.broker_mc, is_broker: true }).select("id").single();
      if (ins.data?.id) customerId = (ins.data as { id: string }).id;
    }
    const { data, error } = await sb.rpc("create_load", {
      p_org: org,
      p_data: {
        customer_id: customerId,
        customer_ref: l.external_id,
        equipment_type: l.equipment_type,
        loaded_miles: l.loaded_miles,
        weight_lbs: l.weight_lbs,
        linehaul_cents: l.rate_cents,
        fuel_surcharge_cents: 0,
        rate_basis: "flat",
        stops: [
          { type: "pickup", name: `${l.origin_city} Shipper`, address: { city: l.origin_city, state: l.origin_state }, appt_start: `${l.pickup_date || today()}T08:00:00Z` },
          { type: "delivery", name: `${l.dest_city} Receiver`, address: { city: l.dest_city, state: l.dest_state }, appt_start: `${l.pickup_date || today()}T17:00:00Z` },
        ],
      },
    });
    setBusy(false);
    if (error) return setErr(error.message);
    say(`Imported ${l.external_id} into Loads.`);
    if (data) location.hash = `#/load?id=${data}`;
  }

  return (
    <div className="page-stack">
      <div className="head">
        <div>
          <h1>Load Board</h1>
          <p className="muted">Search Truckstop postings and import matching freight straight into Loads.</p>
        </div>
        <div className="acts">
          {connected === true ? <StatusPill tone="ok" label="Truckstop connected" /> : <a className="btn" href="#/settings?tab=integrations">Connect Truckstop</a>}
          <a className="btn" href="#/loads">Back to Loads</a>
        </div>
      </div>

      {err && <p className="note bad" role="alert">{err}</p>}

      <section className="card">
        <form onSubmit={runSearch} className="form-grid">
          <div className="field">
            <label htmlFor="lb-o">Origin state</label>
            <input id="lb-o" maxLength={2} placeholder="IL" value={originState} onChange={(e) => setOriginState(e.target.value.toUpperCase())} />
          </div>
          <div className="field">
            <label htmlFor="lb-d">Destination state</label>
            <input id="lb-d" maxLength={2} placeholder="GA" value={destState} onChange={(e) => setDestState(e.target.value.toUpperCase())} />
          </div>
          <div className="field">
            <label htmlFor="lb-eq">Equipment</label>
            <select id="lb-eq" value={eqType} onChange={(e) => setEqType(e.target.value)}>
              <option value="">Any equipment</option>
              <option value="dry_van">Dry van</option>
              <option value="reefer">Reefer</option>
              <option value="flatbed">Flatbed</option>
              <option value="step_deck">Step deck</option>
              <option value="power_only">Power only</option>
            </select>
          </div>
          {perms.view_money && (
            <div className="field">
              <label htmlFor="lb-min">Min rate $</label>
              <input id="lb-min" inputMode="decimal" placeholder="1800" value={minRate} onChange={(e) => setMinRate(e.target.value)} />
            </div>
          )}
          <div className="field">
            <label htmlFor="lb-sn">Save search as</label>
            <input id="lb-sn" placeholder="Optional label" value={searchName} onChange={(e) => setSearchName(e.target.value)} />
          </div>
          <div className="acts" style={{ alignItems: "flex-end" }}>
            <button type="submit" className="btn btn-primary" disabled={busy}><IconSearch size={14} /> {busy ? "Searching…" : "Search loads"}</button>
            <button type="button" className="btn" onClick={saveFilter}><IconPlus size={14} /> Save lane</button>
          </div>
        </form>
      </section>

      {saved.length > 0 && (
        <section className="card">
          <h2>Saved searches</h2>
          <div className="acts" style={{ flexWrap: "wrap", gap: 8 }}>
            {saved.map((s) => (
              <div key={s.id} className="badge" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setOriginState(s.origin_state ?? "");
                    setDestState(s.dest_state ?? "");
                    setEqType(s.equipment_type ?? "");
                    setMinRate(s.min_rate_cents ? String(s.min_rate_cents / 100) : "");
                  }}
                >
                  {s.name}
                </button>
                <button type="button" className="link" aria-label={`Remove ${s.name}`} onClick={() => removeSaved(s.id)}>×</button>
              </div>
            ))}
          </div>
        </section>
      )}

      {results && (
        <section className="card">
          <div className="card-h">
            <h2>Search results ({results.length})</h2>
          </div>
          {!results.length ? (
            <p className="muted">No matching loads returned for those filters.</p>
          ) : (
            <div className="scroll">
              <table className="tbl stack">
                <thead>
                  <tr>
                    <th>Post ID</th>
                    <th>Lane</th>
                    <th>Equipment</th>
                    <th className="num">Miles</th>
                    <th>Broker</th>
                    {perms.view_money && <th className="num">Posted rate</th>}
                    <th>Import</th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((l) => (
                    <tr key={l.external_id}>
                      <td data-l="Post ID"><strong>{l.external_id}</strong></td>
                      <td data-l="Lane">{l.origin_city}, {l.origin_state} <IconArrowRight size={12} /> {l.dest_city}, {l.dest_state}</td>
                      <td data-l="Equipment">{l.equipment_type.replace(/_/g, " ")}</td>
                      <td data-l="Miles" className="num">{l.loaded_miles} mi</td>
                      <td data-l="Broker">{l.broker_name}{l.broker_mc ? ` (MC ${l.broker_mc})` : ""}</td>
                      {perms.view_money && <td data-l="Rate" className="num"><strong>{money(l.rate_cents, true)}</strong></td>}
                      <td>
                        <button type="button" className="btn btn-primary small" disabled={busy || !perms.edit_loads} onClick={() => importLoad(l)}>
                          Import load
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
