import { isDemo } from "../supabase";

/** Open another company the user belongs to. Live: reload so every page starts clean.
 *  Demo: data lives in memory, so tell App to reload the member instead. */
export function openCompany(id: string) {
  try { localStorage.setItem("hc_org", id); } catch { /* storage blocked */ }
  location.hash = "#/today";
  if (isDemo) window.dispatchEvent(new Event("hc-org"));
  else location.reload();
}
