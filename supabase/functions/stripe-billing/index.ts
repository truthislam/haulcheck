// Stripe SaaS subscription billing + webhook handler (Supabase Edge Function, Deno).
// Supports:
//   - Authenticated checkout session creation (Solo $19/mo, Fleet $29 base + $12/truck)
//   - Authenticated Stripe Customer Billing Portal session
//   - Verified Stripe Webhook updating `subscriptions` (`stripe_customer_id`, `stripe_subscription_id` server-only)
import { adminClient, CORS, reply, requireUser, resolveOrgRole, safeJson } from "../_shared/cors.ts";

async function stripePost(path: string, params: Record<string, string>) {
  const key = Deno.env.get("STRIPE_SECRET_KEY");
  if (!key) throw new Error("STRIPE_SECRET_KEY is not configured");
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Stripe HTTP ${res.status}`);
  return data;
}

async function verifyStripeSig(rawBody: string, sigHeader: string, secret: string): Promise<boolean> {
  const parts = Object.fromEntries(sigHeader.split(",").map((kv) => kv.split("=") as [string, string]));
  if (!parts.t || !parts.v1) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${parts.t}.${rawBody}`));
  const hex = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === parts.v1;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const stripeSig = req.headers.get("stripe-signature");
  const admin = adminClient();

  // Path A: Stripe Webhook
  if (stripeSig) {
    const raw = await req.text();
    const whSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
    if (!whSecret || !(await verifyStripeSig(raw, stripeSig, whSecret))) {
      return reply({ error: "invalid stripe signature" }, 401);
    }
    const evt = JSON.parse(raw);
    const obj = evt?.data?.object;
    const orgId = obj?.metadata?.org_id || obj?.client_reference_id;
    if (orgId) {
      const plan = obj?.metadata?.plan === "solo" ? "solo" : "fleet";
      const status = evt.type === "customer.subscription.deleted"
        ? "canceled"
        : obj?.status === "past_due"
          ? "past_due"
          : obj?.status === "trialing"
            ? "trialing"
            : "active";
      await admin.from("subscriptions").upsert({
        org_id: orgId,
        plan,
        status,
        stripe_customer_id: obj?.customer ?? null,
        stripe_subscription_id: obj?.subscription || obj?.id || null,
        billable_trucks: Number(obj?.metadata?.trucks || 1),
        truck_limit: plan === "solo" ? 1 : 50,
        current_period_end: obj?.current_period_end
          ? new Date(Number(obj.current_period_end) * 1000).toISOString()
          : null,
      }, { onConflict: "org_id" });
    }
    return reply({ received: true });
  }

  // Path B: Authenticated Checkout / Customer Portal
  const { sb, user, error } = await requireUser(req);
  if (!user) return reply({ error }, 401);
  const body = await safeJson(req);
  if (!body) return reply({ error: "bad JSON" }, 400);

  const member = await resolveOrgRole(sb, user.id, body.org_id ?? null);
  if (!member || !["owner", "admin"].includes(member.role)) {
    return reply({ error: "owner or admin required" }, 403);
  }
  const orgId = member.org_id;
  const action = String(body.action ?? "checkout");
  const returnUrl = String(body.return_url || "https://app.haulcheck.com/#/settings");

  if (!Deno.env.get("STRIPE_SECRET_KEY")) {
    return reply({ error: "STRIPE_SECRET_KEY is not configured on this project", unconfigured: true }, 503);
  }

  try {
    const { data: sub } = await admin.from("subscriptions").select("*").eq("org_id", orgId).single();

    if (action === "portal") {
      if (!sub?.stripe_customer_id) return reply({ error: "No active Stripe billing customer yet" }, 400);
      const sess = await stripePost("/billing_portal/sessions", {
        customer: sub.stripe_customer_id,
        return_url: returnUrl,
      });
      return reply({ url: sess.url });
    }

    const plan = body.plan === "solo" ? "solo" : "fleet";
    const { count: truckCount } = await admin.from("assets")
      .select("id", { count: "exact", head: true })
      .eq("org_id", orgId).eq("kind", "truck").is("archived_at", null);
    const trucks = Math.max(1, Number(body.trucks || truckCount || 1));

    const params: Record<string, string> = {
      mode: "subscription",
      success_url: `${returnUrl}?billing=success`,
      cancel_url: `${returnUrl}?billing=canceled`,
      client_reference_id: orgId,
      "metadata[org_id]": orgId,
      "metadata[plan]": plan,
      "metadata[trucks]": String(trucks),
    };
    if (sub?.stripe_customer_id) params.customer = sub.stripe_customer_id;

    if (plan === "solo") {
      params["line_items[0][price_data][currency]"] = "usd";
      params["line_items[0][price_data][unit_amount]"] = "1900";
      params["line_items[0][price_data][recurring][interval]"] = "month";
      params["line_items[0][price_data][product_data][name]"] = "Haulcheck Solo Owner-Op (1 Truck)";
      params["line_items[0][quantity]"] = "1";
    } else {
      params["line_items[0][price_data][currency]"] = "usd";
      params["line_items[0][price_data][unit_amount]"] = "2900";
      params["line_items[0][price_data][recurring][interval]"] = "month";
      params["line_items[0][price_data][product_data][name]"] = "Haulcheck Fleet Base Platform";
      params["line_items[0][quantity]"] = "1";
      params["line_items[1][price_data][currency]"] = "usd";
      params["line_items[1][price_data][unit_amount]"] = "1200";
      params["line_items[1][price_data][recurring][interval]"] = "month";
      params["line_items[1][price_data][product_data][name]"] = "Active Power Unit (per truck)";
      params["line_items[1][quantity]"] = String(trucks);
    }

    const sess = await stripePost("/checkout/sessions", params);
    return reply({ url: sess.url, session_id: sess.id });
  } catch (e) {
    return reply({ error: e instanceof Error ? e.message : "Stripe error" }, 502);
  }
});
