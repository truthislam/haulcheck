// Manager voice on the mic button. Fixed commands run here (offline matching);
// anything else opens Ask Haulcheck with the words. Assigning asks "Confirm?" out loud first.
import { useCallback, useRef, useState } from "react";
import { sb } from "../supabase";
import { today } from "./format";
import { canListen, listen, speak, finishListening, parseManager, parseYesNo, MANAGER_HELP } from "./voice";

type Item = { id: string; title: string; detail: string | null };
type Feed = { now: Item[]; today: Item[]; coming_up: Item[] };
type Pos = {
  driver_name: string; truck: string | null; speed_mph: number | null; stale: boolean;
  load: { load_number: string } | null;
  next_stop: { type: string; city: string | null; state: string | null; miles: number | null; eta: string | null } | null;
};
type Drv = { id: string; first_name: string; last_name: string; dispatch_blocked: boolean | null; block_reason: string | null };
type Ld = { id: string; load_number: string; status: string; truck_id: string | null; load_stops: { appt_start: string | null; appt_end: string | null }[]; load_drivers: { driver_id: string }[] };

const NOT_DONE = ["draft", "booked", "assigned", "accepted", "en_route_pickup", "at_pickup", "in_transit", "at_delivery"];
const digits = (s: string) => s.replace(/\D/g, "");
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function tomorrowMorning(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(7, 0, 0, 0);
  return d.toISOString();
}

export function useManagerVoice({ org, say, openCopilot }: { org: string; say: (m: string) => void; openCopilot: (prompt?: string) => void }) {
  const [listening, setListening] = useState(false);
  const lastItem = useRef<Item | null>(null);

  const reply = useCallback(async (text: string) => { say(text); await speak(text, "en"); }, [say]);
  // Tap once to talk, tap again when done. Silence never cuts you off.
  const hear = useCallback(async (untilPause = false) => { setListening(true); try { return await listen("en", { untilPause }); } finally { setListening(false); } }, []);

  async function where(who: string) {
    const { data, error } = await sb.rpc("fleet_positions", { p_org: org });
    if (error) return reply("Couldn't get truck positions.");
    const w = who.toLowerCase();
    const list = (data as Pos[]) ?? [];
    const p = list.find((x) => digits(x.truck ?? "") !== "" && digits(x.truck ?? "") === digits(w))
      ?? list.find((x) => (x.truck ?? "").toLowerCase() === w)
      ?? list.find((x) => x.driver_name.toLowerCase() === w || x.driver_name.toLowerCase().split(" ")[0] === w.split(" ")[0]);
    if (!p) return reply(`I don't see ${who} on the map.`);
    const name = p.truck ? `Truck ${p.truck}, ${p.driver_name}` : p.driver_name;
    if (p.stale) return reply(`${name}: no fresh GPS. Last ping is old.`);
    const moving = (p.speed_mph ?? 0) > 3 ? `moving at ${Math.round(p.speed_mph!)} miles an hour` : "parked";
    const ns = p.next_stop;
    if (!ns) return reply(`${name} is ${moving}, no active load.`);
    const place = [ns.city, ns.state].filter(Boolean).join(", ") || "the next stop";
    const miles = ns.miles != null ? `${Math.round(ns.miles)} miles from ${ns.type} in ${place}` : `headed to ${ns.type} in ${place}`;
    return reply(`${name} is ${moving}, ${miles}${ns.eta ? `, E T A ${clock(ns.eta)}` : ""}.`);
  }

  async function needs() {
    await sb.rpc("sync_attention_events", { p_org: org, p_today: today() });
    const { data, error } = await sb.rpc("today_feed", { p_org: org });
    if (error) return reply("Couldn't load your list.");
    const f = data as Feed;
    const open = [...(f.now ?? []), ...(f.today ?? []), ...(f.coming_up ?? [])];
    lastItem.current = open[0] ?? null;
    if (!open.length) return reply("Nothing needs you right now.");
    const top = open[0];
    return reply(`${open.length} ${open.length === 1 ? "thing needs" : "things need"} you. First: ${top.title}${top.detail ? `. ${top.detail}` : ""}.`);
  }

  async function snooze() {
    const it = lastItem.current;
    if (!it) return reply("Ask what needs you first, then say snooze that.");
    const { error } = await sb.rpc("snooze_event", { p_id: it.id, p_until: tomorrowMorning() });
    if (error) return reply("Couldn't snooze it.");
    lastItem.current = null;
    return reply(`Snoozed "${it.title}" until 7 tomorrow morning.`);
  }

  async function assign(loadDigits: string, driverName: string) {
    const [lr, dr] = await Promise.all([
      sb.from("loads").select("id, load_number, status, truck_id, load_stops(appt_start, appt_end), load_drivers(driver_id)").eq("org_id", org).in("status", NOT_DONE),
      sb.from("drivers").select("id, first_name, last_name, dispatch_blocked, block_reason").eq("org_id", org).is("archived_at", null),
    ]);
    if (lr.error || dr.error) return reply("Couldn't look up loads and drivers.");
    const loads = ((lr.data as Ld[]) ?? []).filter((l) => digits(l.load_number) === loadDigits || digits(l.load_number).endsWith(loadDigits));
    if (!loads.length) return reply(`I can't find an open load ${loadDigits}.`);
    if (loads.length > 1) return reply(`More than one load ends in ${loadDigits}. Say the full number.`);
    const load = loads[0];
    const n = driverName.toLowerCase();
    const drivers = ((dr.data as Drv[]) ?? []).filter((d) => `${d.first_name} ${d.last_name}`.toLowerCase() === n || d.first_name.toLowerCase() === n.split(" ")[0]);
    if (!drivers.length) return reply(`I can't find a driver named ${driverName}.`);
    if (drivers.length > 1) return reply(`More than one driver named ${driverName}. Say first and last name.`);
    const d = drivers[0];
    const full = `${d.first_name} ${d.last_name}`;
    if (load.load_drivers.some((x) => x.driver_id === d.id)) return reply(`${full} is already on load ${load.load_number}.`);
    if (load.load_drivers.length) return reply(`Load ${load.load_number} already has a driver. Move it in Dispatch.`);
    if (d.dispatch_blocked) return reply(`${full} is blocked from dispatch${d.block_reason ? `: ${d.block_reason}` : ""}.`);

    // Same checks as Dispatch: driver schedule, then the driver's truck.
    const t = today();
    const [conf, asg] = await Promise.all([
      sb.rpc("driver_conflicts", { p_load: load.id, p_driver: d.id }),
      sb.from("asset_assignments").select("truck_id, trailer_id").eq("org_id", org).eq("driver_id", d.id).lte("starts_on", t).or(`ends_on.is.null,ends_on.gte.${t}`).order("starts_on", { ascending: false }).limit(1),
    ]);
    if (conf.error) return reply("Couldn't check the driver's schedule.");
    const truckId = load.truck_id ?? (asg.data?.[0]?.truck_id as string | undefined) ?? null;
    const ts = load.load_stops.flatMap((s) => [s.appt_start, s.appt_end]).filter(Boolean).sort() as string[];
    let truckConf = 0;
    if (truckId && ts.length) {
      const tr = await sb.rpc("truck_conflicts", { p_org: org, p_truck: truckId, p_start: ts[0], p_end: ts[ts.length - 1], p_exclude: load.id });
      truckConf = ((tr.data as unknown[]) ?? []).length;
    }
    if (((conf.data as unknown[]) ?? []).length || truckConf) {
      await reply(`${full} or the truck has a schedule conflict with load ${load.load_number}. Opening Dispatch so you can check.`);
      location.hash = "#/dispatch";
      return;
    }

    await reply(`Assign load ${load.load_number} to ${full}? Say yes or no.`);
    let ans = "";
    try { ans = await hear(true); } catch { /* treated as no answer */ }
    if (parseYesNo(ans) !== "yes") return reply("Okay, not assigned.");

    const ins = await sb.from("load_drivers").insert({ org_id: org, load_id: load.id, driver_id: d.id, role: "primary" });
    if (ins.error) return reply("Driver not assigned. " + ins.error.message);
    const patch: Record<string, unknown> = {};
    if (["draft", "booked"].includes(load.status)) patch.status = "assigned";
    if (!load.truck_id && asg.data?.[0]) {
      patch.truck_id = asg.data[0].truck_id;
      if (asg.data[0].trailer_id) patch.trailer_id = asg.data[0].trailer_id;
    }
    if (Object.keys(patch).length) {
      const u = await sb.from("loads").update(patch).eq("id", load.id);
      if (u.error) return reply("Driver added, but the load did not update.");
    }
    return reply(`Assigned ${load.load_number} to ${d.first_name}.`);
  }

  const onMic = async () => {
    if (listening) { finishListening(); return; }
    if (!canListen()) { openCopilot(); return; } // no speech in this browser: type instead
    let heard: string;
    try { heard = await hear(); } catch (e) { return say((e as Error).message); }
    if (!heard) return say("Didn't hear anything. Tap the mic to try again."); // on screen only, never spoken
    const it = parseManager(heard);
    try {
      switch (it.kind) {
        case "where": return await where(it.who);
        case "needs": return await needs();
        case "snooze": return await snooze();
        case "assign": return await assign(it.load, it.driver);
        case "help": return await reply(MANAGER_HELP);
        case "ask": return openCopilot(it.text);
      }
    } catch (e) {
      return reply("Something went wrong. " + (e as Error).message);
    }
  };

  return { listening, onMic };
}
