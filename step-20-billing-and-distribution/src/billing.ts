import type { OrgBilling, MonthlyUsageRecord } from "./org-billing";
import {
  resolveCheckoutSessionOrg,
  tenantObjectName,
  withTenantDb,
  type TenantContext,
  type TenantEnv,
} from "./tenant";

export type PlanId = "free" | "pro" | "team";

export interface PlanRecord {
  plan_id: PlanId;
  name: string;
  monthly_price_cents: number;
  monthly_tool_limit: number;
  monthly_report_limit: number;
  status: string;
  last_event_created_at: number;
}

export interface BillingEnv extends TenantEnv {
  ORG_BILLING?: DurableObjectNamespace<OrgBilling>;
  STRIPE_SECRET_KEY?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  CHATGPT_LISTING_MODE?: string;
}


export function isCommercePolicyRestricted(env: BillingEnv, request?: Request): boolean {
  if (env.CHATGPT_LISTING_MODE === "true") return true;
  if (request?.headers.get("x-commerce-policy") === "chatgpt-listing") return true;
  return false;
}

export function getOrgBillingStub(env: BillingEnv, tenant: Pick<TenantContext, "orgId" | "userId">) {
  if (!env.ORG_BILLING) {
    throw new Error("ORG_BILLING Durable Object binding is not configured.");
  }
  const id = env.ORG_BILLING.idFromName(tenantObjectName(tenant, "org"));
  return env.ORG_BILLING.get(id);
}

export async function getCompanyPlan(env: BillingEnv, tenant: TenantContext): Promise<PlanRecord> {
  return await withTenantDb(env, tenant, async (sql) => {
    const rows = (await sql`
      SELECT p.plan_id, p.name, p.monthly_price_cents, p.monthly_tool_limit, p.monthly_report_limit,
        cs.status, cs.last_event_created_at
      FROM company_subscriptions cs
      JOIN plans p ON p.plan_id = cs.plan_id
      WHERE cs.org_id = ${tenant.orgId}
      LIMIT 1;
    `) as Array<Record<string, unknown>>;

    if (rows.length > 0) {
      const r = rows[0];
      return {
        plan_id: r.plan_id as PlanId,
        name: String(r.name),
        monthly_price_cents: Number(r.monthly_price_cents),
        monthly_tool_limit: Number(r.monthly_tool_limit),
        monthly_report_limit: Number(r.monthly_report_limit),
        status: String(r.status || "active"),
        last_event_created_at: Number(r.last_event_created_at || 0),
      };
    }

    return {
      plan_id: "free",
      name: "Free Starter",
      monthly_price_cents: 0,
      monthly_tool_limit: 50,
      monthly_report_limit: 2,
      status: "active",
      last_event_created_at: 0,
    };
  });
}

export async function getCompanyPlanAndUsage(
  env: BillingEnv,
  tenant: TenantContext,
  origin: string,
  commercePolicyMode = false
): Promise<{
  company: string;
  plan: PlanRecord;
  usage: MonthlyUsageRecord;
  upgrade_url: string | null;
  commerce_policy_mode: boolean;
}> {
  const plan = await getCompanyPlan(env, tenant);
  const usage = env.ORG_BILLING
    ? await getOrgBillingStub(env, tenant).getUsage()
    : { month: new Date().toISOString().slice(0, 7), toolCalls: 0, reportRuns: 0 };

  let upgradeUrl: string | null = null;
  if (!commercePolicyMode && plan.plan_id !== "team" && tenant.role === "admin") {
    try {
      const targetPlan: "pro" | "team" = plan.plan_id === "free" ? "pro" : "team";
      const session = await createCheckoutSessionForCompany(env, tenant, targetPlan, origin);
      if (session.ok) {
        upgradeUrl = session.checkout_url;
      }
    } catch {
      upgradeUrl = null;
    }
  }

  return {
    company: tenant.orgName,
    plan,
    usage,
    upgrade_url: upgradeUrl,
    commerce_policy_mode: commercePolicyMode,
  };
}

/**
 * Server-side plan & atomic DO usage check run on every tool call.
 */
export async function enforcePlanUsageLimit(
  env: BillingEnv,
  tenant: TenantContext,
  kind: "tool_call" | "report_run",
  origin: string,
  commercePolicyMode = false
): Promise<{ ok: true; plan: PlanRecord; usage: MonthlyUsageRecord } | { ok: false; error: string }> {
  const plan = await getCompanyPlan(env, tenant);

  if (plan.status === "cancelled" || plan.status === "canceled") {
    const upgradeNote = commercePolicyMode
      ? "Contact your company administrator to restore your subscription."
      : "Ask your company administrator to run upgrade_plan to restore your subscription.";
    return {
      ok: false,
      error: `Subscription cancelled: ${tenant.orgName} no longer has an active plan. ${upgradeNote}`,
    };
  }

  if (!env.ORG_BILLING) {
    return {
      ok: true,
      plan,
      usage: { month: new Date().toISOString().slice(0, 7), toolCalls: 0, reportRuns: 0 },
    };
  }

  const limit = kind === "report_run" ? plan.monthly_report_limit : plan.monthly_tool_limit;
  const res = await getOrgBillingStub(env, tenant).checkAndConsume(kind, limit);
  if (!res.allowed) {
    const upgradeNote = commercePolicyMode
      ? "Contact your administrator to adjust your company quota."
      : "Ask your company administrator to run upgrade_plan or use the PlanUsage upgrade button outside chat.";
    return {
      ok: false,
      error: `Plan limit reached (${plan.name}): ${tenant.orgName} has used ${kind === "report_run" ? res.usage.reportRuns : res.usage.toolCalls}/${limit} monthly ${kind === "report_run" ? "reports" : "tool calls"}. ${upgradeNote}`,
    };
  }

  return { ok: true, plan, usage: res.usage };
}

export async function createCheckoutSessionForCompany(
  env: BillingEnv,
  tenant: TenantContext,
  targetPlanId: "pro" | "team",
  origin: string
): Promise<{ ok: true; session_id: string; checkout_url: string; target_plan_id: string } | { ok: false; error: string }> {
  if (tenant.role !== "admin") {
    return {
      ok: false,
      error: "403 Forbidden: Only company owners or admins can upgrade the company plan.",
    };
  }

  let sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  let checkoutUrl = `${origin}/checkout/test?session_id=${encodeURIComponent(sessionId)}&plan=${encodeURIComponent(targetPlanId)}`;

  if (env.STRIPE_SECRET_KEY) {
    const priceId = targetPlanId === "team" ? env.STRIPE_PRICE_TEAM : env.STRIPE_PRICE_PRO;
    if (!priceId) {
      return {
        ok: false,
        error: `Missing Stripe price configuration for plan "${targetPlanId}".`,
      };
    }

    const params = new URLSearchParams();
    params.set("mode", "subscription");
    params.set("line_items[0][price]", priceId);
    params.set("line_items[0][quantity]", "1");
    params.set("success_url", `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`);
    params.set("cancel_url", `${origin}/checkout/cancel`);
    params.set("client_reference_id", tenant.orgId);
    if (tenant.email) {
      params.set("customer_email", tenant.email);
    }
    params.set("metadata[org_id]", tenant.orgId);
    params.set("metadata[target_plan]", targetPlanId);

    const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });

    const stripeData = (await stripeRes.json()) as {
      id?: string;
      url?: string;
      error?: { message?: string };
    };

    if (!stripeRes.ok || !stripeData.id || !stripeData.url) {
      return {
        ok: false,
        error: `Stripe Checkout session creation failed: ${stripeData.error?.message || stripeRes.statusText}`,
      };
    }

    sessionId = stripeData.id;
    checkoutUrl = stripeData.url;
  }

  await withTenantDb(env, tenant, async (sql) => {
    await sql`
      INSERT INTO stripe_checkout_sessions (session_id, org_id, user_id, target_plan_id, status)
      VALUES (${sessionId}, ${tenant.orgId}, ${tenant.userId}, ${targetPlanId}, 'pending');
    `;
  });

  return {
    ok: true,
    session_id: sessionId,
    checkout_url: checkoutUrl,
    target_plan_id: targetPlanId,
  };
}

export async function signStripeWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSeconds = Math.floor(Date.now() / 1000)
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestampSeconds}.${rawBody}`));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestampSeconds},v1=${hex}`;
}

export async function verifyStripeWebhookSignature(
  rawBody: string,
  sigHeader: string | null,
  webhookSecret: string
): Promise<boolean> {
  if (!sigHeader) return false;
  const parts = new Map<string, string>();
  for (const segment of sigHeader.split(",")) {
    const [k, v] = segment.split("=", 2);
    if (k && v) parts.set(k.trim(), v.trim());
  }
  const ts = Number(parts.get("t"));
  const v1 = parts.get("v1");
  if (!ts || !v1 || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) {
    return false;
  }

  const expectedHeader = await signStripeWebhookPayload(rawBody, webhookSecret, ts);
  const expectedV1 = expectedHeader.split("v1=")[1] || "";
  if (v1.length !== expectedV1.length) return false;

  let diff = 0;
  for (let i = 0; i < v1.length; i++) {
    diff |= v1.charCodeAt(i) ^ expectedV1.charCodeAt(i);
  }
  return diff === 0;
}

export async function processStripeWebhookEvent(
  env: BillingEnv,
  rawBody: string,
  sigHeader: string | null
): Promise<{ status: number; body: Record<string, unknown> }> {
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) return { status: 500, body: { error: "STRIPE_WEBHOOK_SECRET is not configured" } };
  const valid = await verifyStripeWebhookSignature(rawBody, sigHeader, webhookSecret);
  if (!valid) {
    return { status: 400, body: { error: "Invalid Stripe-Signature" } };
  }

  let event: {
    id?: string;
    type?: string;
    created?: number;
    data?: { object?: { id?: string; status?: string; metadata?: Record<string, string> } };
  };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "Malformed JSON payload" } };
  }

  const eventId = event.id;
  const eventType = event.type;
  const eventCreated = Number(event.created || Math.floor(Date.now() / 1000));
  const sessionId = event.data?.object?.id;

  if (!eventId || !eventType || !sessionId) {
    return { status: 400, body: { error: "Missing event id, type, or object id" } };
  }

  // Narrow lookup by stored session_id ONLY (never trust client/Stripe metadata.org_id)
  const resolved = await resolveCheckoutSessionOrg(env, sessionId);
  if (!resolved) {
    return { status: 404, body: { error: "Checkout session not found" } };
  }

  const syntheticTenant: TenantContext = {
    orgId: resolved.orgId,
    userId: "stripe-webhook",
    role: "admin",
    tier: resolved.orgId === "org_beta" ? "enterprise" : "shared",
    orgName: resolved.orgId,
    userName: "Stripe Webhook",
    email: "",
    dbBinding: "DATABASE_URL",
  };

  const outcome = await withTenantDb(env, syntheticTenant, async (sql) => {
    const insertedEvent = (await sql`
      INSERT INTO stripe_webhook_events (event_id, org_id, event_type, event_created_at)
      VALUES (${eventId}, ${resolved.orgId}, ${eventType}, ${eventCreated})
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id;
    `) as Array<{ event_id: string }>;

    if (insertedEvent.length === 0) {
      return { deduplicated: true, orgId: resolved.orgId };
    }

    const subRows = (await sql`
      SELECT last_event_created_at FROM company_subscriptions WHERE org_id = ${resolved.orgId} LIMIT 1;
    `) as Array<{ last_event_created_at?: string | number }>;
    const lastCreated = Number(subRows[0]?.last_event_created_at || 0);

    if (eventCreated < lastCreated) {
      return { ignored_out_of_order: true, orgId: resolved.orgId, eventCreated, lastCreated };
    }

    if (eventType === "checkout.session.completed") {
      await sql`
        INSERT INTO company_subscriptions (org_id, plan_id, status, last_event_created_at, updated_at)
        VALUES (${resolved.orgId}, ${resolved.targetPlanId}, 'active', ${eventCreated}, NOW())
        ON CONFLICT (org_id) DO UPDATE SET
          plan_id = EXCLUDED.plan_id,
          status = 'active',
          last_event_created_at = EXCLUDED.last_event_created_at,
          updated_at = NOW();
      `;
      await sql`
        UPDATE stripe_checkout_sessions
        SET status = 'completed'
        WHERE org_id = ${resolved.orgId} AND session_id = ${sessionId};
      `;
      return { updated: true, orgId: resolved.orgId, plan: resolved.targetPlanId, status: "active" };
    }

    if (eventType === "customer.subscription.deleted") {
      await sql`
        INSERT INTO company_subscriptions (org_id, plan_id, status, last_event_created_at, updated_at)
        VALUES (${resolved.orgId}, 'free', 'cancelled', ${eventCreated}, NOW())
        ON CONFLICT (org_id) DO UPDATE SET
          plan_id = 'free',
          status = 'cancelled',
          last_event_created_at = EXCLUDED.last_event_created_at,
          updated_at = NOW();
      `;
      return { updated: true, orgId: resolved.orgId, plan: "free", status: "cancelled" };
    }

    return { ignored_event_type: eventType, orgId: resolved.orgId };
  });

  return { status: 200, body: { ok: true, ...outcome } };
}

export async function handleBillingRoutes(
  request: Request,
  env: BillingEnv,
  origin: string,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  const url = new URL(request.url);

  if (url.pathname === "/stripe/webhook" && request.method === "POST") {
    const rawBody = await request.text();
    const sigHeader = request.headers.get("Stripe-Signature");
    const res = await processStripeWebhookEvent(env, rawBody, sigHeader);
    return new Response(JSON.stringify(res.body), {
      status: res.status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  if (url.pathname === "/checkout/success" && request.method === "GET") {
    const sessionId = url.searchParams.get("session_id") || "";
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Stockroom Billing · Payment Complete</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; max-width: 440px; width: 100%; box-shadow: 0 4px 16px rgba(15, 23, 42, 0.06); }
    .badge { display: inline-block; background: #ecfdf5; color: #047857; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #475569; line-height: 1.5; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">STRIPE CHECKOUT COMPLETE</div>
    <h1>Subscription Payment Received</h1>
    <p>Session: <code>${sessionId || "completed"}</code></p>
    <p>Stripe has sent a signed <code>checkout.session.completed</code> webhook to update your company plan in Neon. You can now return to Claude or ChatGPT and run <code>get_my_plan</code> to see your upgraded limits.</p>
  </div>
</body>
</html>`;
    return new Response(html, { headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8" } });
  }

  if (url.pathname === "/checkout/cancel" && request.method === "GET") {
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Stockroom Billing · Checkout Cancelled</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; max-width: 440px; width: 100%; box-shadow: 0 4px 16px rgba(15, 23, 42, 0.06); }
    .badge { display: inline-block; background: #fef3c7; color: #b45309; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #475569; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">CHECKOUT CANCELLED</div>
    <h1>No Changes Made</h1>
    <p>Your company plan has not been changed. You can return to Claude or ChatGPT anytime.</p>
  </div>
</body>
</html>`;
    return new Response(html, { headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8" } });
  }

  if (url.pathname === "/checkout/test" && request.method === "GET") {
    const sessionId = url.searchParams.get("session_id") || "";
    const plan = url.searchParams.get("plan") || "pro";
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Stockroom Billing · Stripe Test Checkout</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; max-width: 440px; width: 100%; box-shadow: 0 4px 16px rgba(15, 23, 42, 0.06); }
    .badge { display: inline-block; background: #eff6ff; color: #1d4ed8; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #475569; line-height: 1.5; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
    button { margin-top: 16px; width: 100%; background: #2563eb; color: #ffffff; border: none; border-radius: 8px; padding: 12px; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #1d4ed8; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">STRIPE TEST MODE · OUTSIDE CHAT</div>
    <h1>Upgrade to ${plan.toUpperCase()} Plan</h1>
    <p>Checkout Session: <code>${sessionId || "missing_session_id"}</code></p>
    <p>Payment happens outside the AI chat. Completing this test-mode checkout triggers a signed <code>checkout.session.completed</code> webhook to update your company plan in Neon.</p>
    <form method="POST" action="/checkout/test/complete">
      <input type="hidden" name="session_id" value="${sessionId}" />
      <input type="hidden" name="plan" value="${plan}" />
      <button type="submit">Complete Test-Mode Upgrade</button>
    </form>
  </div>
</body>
</html>`;
    return new Response(html, { headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8" } });
  }

  if (url.pathname === "/checkout/test/complete" && request.method === "POST") {
    const form = await request.formData();
    const sessionId = String(form.get("session_id") || "");
    if (!sessionId) {
      return new Response("Missing session_id", { status: 400, headers: corsHeaders });
    }
    const payload = JSON.stringify({
      id: `evt_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      type: "checkout.session.completed",
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: sessionId, status: "complete" } },
    });
    const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) return new Response("STRIPE_WEBHOOK_SECRET is not configured", { status: 500, headers: corsHeaders });
    const sig = await signStripeWebhookPayload(payload, webhookSecret);
    const res = await processStripeWebhookEvent(env, payload, sig);
    return new Response(
      `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:40px;background:#f8fafc;"><h2>Test-Mode Upgrade Processed</h2><pre>${JSON.stringify(res.body, null, 2)}</pre><p>You can now return to Claude or ChatGPT and run <code>get_my_plan</code>.</p></body></html>`,
      { status: res.status, headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8" } }
    );
  }

  return null;
}
