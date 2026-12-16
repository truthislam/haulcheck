import { createClient } from "@supabase/supabase-js";
import { createDemoClient } from "./demo/client";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
export const isDemo = import.meta.env.VITE_DEMO === "1" || (typeof location !== "undefined" && new URLSearchParams(location.search).get("demo") === "1");

// Without env vars the app shows a setup screen (main.tsx) instead of a blank page.
export const configured = isDemo || Boolean(url && key);
export const sb = isDemo
  ? (createDemoClient() as unknown as ReturnType<typeof createClient>)
  : createClient(url || "http://localhost:54321", key || "missing-anon-key");
