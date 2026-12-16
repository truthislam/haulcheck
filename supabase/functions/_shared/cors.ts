// Shared Deno Edge helpers for Haulcheck Supabase Edge Functions.
import { createClient } from "npm:@supabase/supabase-js@2";

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

export const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: CORS });

export function authClient(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { auth: { persistSession: false }, global: { headers: { Authorization: auth } } },
  );
}

export function adminClient() {
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );
}

export async function requireUser(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  const sb = authClient(req);
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return { sb, user: null as any, error: "sign in first" };
  const { data: { user }, error } = await sb.auth.getUser(token);
  if (error || !user) return { sb, user: null as any, error: "sign in first" };
  return { sb, user, error: null };
}

export async function resolveOrgRole(
  sb: ReturnType<typeof createClient>,
  userId: string,
  requestedOrgId?: string | null,
) {
  let q = sb.from("members").select("id, org_id, role").eq("user_id", userId).is("archived_at", null);
  if (requestedOrgId) q = q.eq("org_id", requestedOrgId);
  const { data, error } = await q.order("joined_at", { ascending: true, nullsFirst: false }).limit(1);
  if (error || !data?.length) return null;
  return data[0] as { id: string; org_id: string; role: string };
}

export async function safeJson(req: Request): Promise<any | null> {
  try { return await req.json(); } catch { return null; }
}

// The cron sends the Vault service key, which can differ in format from this
// runtime's SUPABASE_SERVICE_ROLE_KEY (legacy JWT vs new sb_secret_ key).
// Exact match first; otherwise a JWT claiming service_role must pass a
// service-only Auth admin call, so a forged token is still rejected.
export async function isServiceRole(req: Request): Promise<boolean> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  if (key && token === key) return true;
  try {
    const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    if (JSON.parse(atob(b64)).role !== "service_role") return false;
  } catch { return false; }
  const probe = createClient(Deno.env.get("SUPABASE_URL")!, token, { auth: { persistSession: false } });
  const { error } = await probe.auth.admin.listUsers({ page: 1, perPage: 1 });
  return !error;
}
