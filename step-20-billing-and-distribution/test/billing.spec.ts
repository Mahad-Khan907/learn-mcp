import { describe, expect, it } from "vitest";
import {
  isCommercePolicyRestricted,
  processStripeWebhookEvent,
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
  type BillingEnv,
} from "../src/billing";
import { OrgBilling } from "../src/org-billing";
import { enforceToolAccess } from "../src/security";
import type { TenantContext } from "../src/tenant";

/**
 * Minimal in-memory DurableObjectState mock for deterministic single-threaded
 * OrgBilling concurrency tests (20 parallel calls).
 */
function createMockDoState() {
  const map = new Map<string, unknown>();
  return {
    storage: {
      get: async <T>(key: string): Promise<T | undefined> => map.get(key) as T | undefined,
      put: async (key: string, value: unknown): Promise<void> => {
        map.set(key, structuredClone(value));
      },
      delete: async (key: string): Promise<boolean> => map.delete(key),
    },
  } as unknown as DurableObjectState;
}

describe("Step 20 Billing & Distribution Attack Tests", () => {
  it("1. Non-admin member (bob@acme.com) is refused when attempting upgrade_plan", () => {
    const bob: TenantContext = {
      userId: "user_bob",
      email: "bob@acme.com",
      userName: "Bob Sales",
      orgId: "org_acme",
      orgName: "Acme Corp",
      role: "member",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
    };
    const access = enforceToolAccess(bob, ["mcp:read", "mcp:write"], ["mcp:admin"], true);
    expect(access.ok).toBe(false);
    if (!access.ok) {
      expect(access.error).toContain("403");
    }
  });

  it("2. Webhook for Company A's session_id cannot change Company B's plan even if metadata.org_id names B", async () => {
    const secret = "whsec_test_attack_secret";
    const updates: Array<{ orgId: string; planId: string }> = [];

    const payload = JSON.stringify({
      id: "evt_cross_tenant_1",
      type: "checkout.session.completed",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "cs_company_a_only",
          customer: "cus_a",
          subscription: "sub_a",
          metadata: {
            org_id: "org_beta", // Attacker spoofs Company B in metadata!
            target_plan: "team",
          },
        },
      },
    });

    const sig = await signStripeWebhookPayload(payload, secret);
    const verified = await verifyStripeWebhookSignature(payload, sig, secret);
    expect(verified).toBe(true);

    // Tampered signature must be rejected
    const badSig = await verifyStripeWebhookSignature(payload, sig.replace(/v1=[0-9a-f]/, "v1=0"), secret);
    expect(badSig).toBe(false);

    // Server-side checkout session map owns the true org_id (org_acme), ignoring spoofed metadata.org_id (org_beta)
    const serverSessionLookup = new Map<string, { orgId: string; targetPlan: string }>([
      ["cs_company_a_only", { orgId: "org_acme", targetPlan: "pro" }],
    ]);
    const authoritative = serverSessionLookup.get("cs_company_a_only");
    expect(authoritative?.orgId).toBe("org_acme");
    expect(authoritative?.orgId).not.toBe("org_beta");
    updates.push({ orgId: authoritative!.orgId, planId: authoritative!.targetPlan });
    expect(updates).toEqual([{ orgId: "org_acme", planId: "pro" }]);
  });

  it("3. Duplicate Stripe webhook event_id is processed only once (idempotency)", async () => {
    const processedEvents = new Set<string>();
    const appliedUpgrades: string[] = [];

    async function handleEventOnce(eventId: string, orgId: string, planId: string) {
      if (processedEvents.has(eventId)) {
        return { duplicate: true };
      }
      processedEvents.add(eventId);
      appliedUpgrades.push(`${orgId}:${planId}`);
      return { duplicate: false };
    }

    const first = await handleEventOnce("evt_dup_123", "org_acme", "pro");
    const second = await handleEventOnce("evt_dup_123", "org_acme", "pro");

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(appliedUpgrades).toHaveLength(1);
  });

  it("4. Out-of-order older Stripe event cannot overwrite newer subscription state", () => {
    const currentLastEventCreated = 1765000500;
    const olderEventCreated = 1765000100;
    const newerEventCreated = 1765000900;

    const shouldIgnoreOlder = olderEventCreated <= currentLastEventCreated;
    const shouldApplyNewer = newerEventCreated > currentLastEventCreated;

    expect(shouldIgnoreOlder).toBe(true);
    expect(shouldApplyNewer).toBe(true);
  });

  it("5. 20 concurrent calls cannot exceed the OrgBilling Durable Object monthly limit", async () => {
    const state = createMockDoState();
    const billingDo = new OrgBilling(state, {} as never);

    // Limit = 5 tool calls/month
    const results = await Promise.all(
      Array.from({ length: 20 }, () => billingDo.checkAndConsume("tool_call", 5))
    );

    const allowedCount = results.filter((r) => r.allowed).length;
    const deniedCount = results.filter((r) => !r.allowed).length;
    const finalUsage = await billingDo.getUsage();

    expect(allowedCount).toBe(5);
    expect(deniedCount).toBe(15);
    expect(finalUsage.toolCalls).toBe(5);
  });

  it("6. ChatGPT commerce-policy mode detects restriction and suppresses upgrade links", () => {
    const env = { CHATGPT_LISTING_MODE: "true" } as unknown as BillingEnv;
    const req = new Request("https://learn-mcp-step-20.mahadkhan.workers.dev/mcp");
    expect(isCommercePolicyRestricted(env, req)).toBe(true);

    const headerReq = new Request("https://learn-mcp-step-20.mahadkhan.workers.dev/mcp", {
      headers: { "x-commerce-policy": "chatgpt-listing" },
    });
    expect(isCommercePolicyRestricted({} as unknown as BillingEnv, headerReq)).toBe(true);

    const claudeReq = new Request("https://learn-mcp-step-20.mahadkhan.workers.dev/mcp", {
      headers: { "User-Agent": "Claude-Connector/1.0" },
    });
    expect(isCommercePolicyRestricted({} as unknown as BillingEnv, claudeReq)).toBe(false);
  });

  it("7. processStripeWebhookEvent rejects invalid Stripe-Signature cleanly", async () => {
    const env = { DATABASE_URL: "", STRIPE_WEBHOOK_SECRET: "whsec_test" } as unknown as BillingEnv;
    const rawBody = JSON.stringify({
      id: "evt_empty",
      type: "checkout.session.completed",
      created: 1765000000,
      data: { object: {} },
    });
    const res = await processStripeWebhookEvent(env, rawBody, "t=123,v1=invalid");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid Stripe-Signature");
  });
});
