import {
  resolveTenantContext,
  tenantObjectName,
  withTenantDb,
  type TenantContext,
  type TenantEnvelope,
  type TenantEnv,
} from "./tenant";
import type { BusinessEventType, UserState } from "./user-state";
import { withSpan } from "./observability";

/**
 * Documented Event 1: `order.created`
 * Emitted in the same Neon transaction as `create_order` / `submit_draft` via `event_outbox`.
 * Payload is intentionally small and free of PII (no customer email, phone, or address).
 */
export interface OrderCreatedPayload {
  order_id: string;
  order_total: string;
  customer_name: string;
  order_date: string;
}

/**
 * Documented Event 2: `sales.threshold_reached`
 * Emitted at most once per calendar month when monthly company revenue crosses `company_settings.sales_threshold`.
 * Suggests an actionable follow-up (starting a sales report task or opening SalesChart).
 */
export interface SalesThresholdReachedPayload {
  month: string;
  total: string;
  threshold: string;
  suggested_action: string;
}

export interface BusinessEvent {
  event_id: string;
  event_type: BusinessEventType;
  org_id: string;
  user_id: string;
  created_at: string;
  data: OrderCreatedPayload | SalesThresholdReachedPayload;
}

export interface EventQueueMessage {
  envelope: TenantEnvelope;
  event: BusinessEvent;
}

export interface EventsEnv extends TenantEnv {
  USER_STATE?: DurableObjectNamespace<UserState>;
  EVENTS_QUEUE?: Queue<EventQueueMessage>;
}

/**
 * Strict SSRF validation for webhook URLs:
 * - HTTPS only
 * - Rejects localhost, .local, .internal, IPv6 loopback/ULA/link-local, and private/reserved IPv4 ranges
 * - Delivery uses `redirect: "error"` so 3xx redirects to internal targets are never followed
 */
export function validateWebhookUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Invalid webhook URL format." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Webhook URL must use HTTPS (https://)." };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) {
    return { ok: false, error: "Webhook URL must include a valid hostname." };
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("::ffff:")
  ) {
    return { ok: false, error: `Webhook host "${host}" is a forbidden local or internal address.` };
  }

  // Reject raw IPv4 private/loopback/link-local/CGNAT/unspecified addresses
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b, c, d] = ipv4Match.map(Number);
    if (
      a > 255 || b > 255 || c > 255 || d > 255 ||
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return { ok: false, error: `Webhook IP "${host}" is in a forbidden private or reserved range.` };
    }
  }

  // Reject decimal/hex single-number IP encodings (e.g. 2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return { ok: false, error: `Numeric host "${host}" is forbidden.` };
  }

  return { ok: true, url: parsed.toString() };
}

/**
 * Publish outbox events produced inside the order transaction onto Cloudflare Queues.
 * Called only AFTER the Neon transaction commits, so rolled-back orders never emit events.
 */
export async function dispatchOutboxEventsToQueue(
  env: EventsEnv,
  tenant: TenantContext,
  events: BusinessEvent[]
): Promise<void> {
  if (!env.EVENTS_QUEUE || events.length === 0) return;

  for (const event of events) {
    const envelope = {
      orgId: tenant.orgId,
      userId: tenant.userId,
      requestId: event.event_id,
    };
    await withSpan("queue.publish", { orgId: tenant.orgId, eventType: event.event_type }, async () => {
      await env.EVENTS_QUEUE!.send({ envelope, event });
    });
  }
}

/**
 * List recent published business events for the authenticated company (fallback for clients without MCP Events).
 */
export async function listRecentEventsForTenant(
  env: EventsEnv,
  tenant: TenantContext,
  limit = 20,
  eventType?: BusinessEventType
) {
  return await withTenantDb(env, tenant, async (sql) => {
    const rows = eventType
      ? ((await sql`
          SELECT event_id, event_type, user_id, payload_json, delivery_status, created_at
          FROM events
          WHERE org_id = ${tenant.orgId} AND event_type = ${eventType}
          ORDER BY created_at DESC
          LIMIT ${limit};
        `) as Array<Record<string, unknown>>)
      : ((await sql`
          SELECT event_id, event_type, user_id, payload_json, delivery_status, created_at
          FROM events
          WHERE org_id = ${tenant.orgId}
          ORDER BY created_at DESC
          LIMIT ${limit};
        `) as Array<Record<string, unknown>>);

    return {
      company: tenant.orgName,
      count: rows.length,
      events: rows.map((r) => ({
        event_id: r.event_id,
        event_type: r.event_type,
        delivery_status: r.delivery_status,
        created_at: r.created_at,
        data: r.payload_json,
      })),
    };
  });
}

/**
 * Queue consumer for `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq`.
 * Enforces tenant isolation, deduplicates by (org_id, event_id), updates `event_outbox` + `events`,
 * and delivers webhooks with SSRF protection + `redirect: "error"`.
 */
export async function handleEventsQueueBatch(
  batch: MessageBatch<EventQueueMessage>,
  env: EventsEnv
): Promise<void> {
  const isDlq = batch.queue.endsWith("-dlq");

  for (const msg of batch.messages) {
    const body = msg.body;
    if (!body?.envelope?.orgId || !body?.event?.event_id || body.event.org_id !== body.envelope.orgId) {
      msg.ack();
      continue;
    }

    const { envelope, event } = body;
    const baseTenant: TenantContext = {
      orgId: envelope.orgId,
      userId: envelope.userId,
      role: "member",
      tier: "shared",
      orgName: envelope.orgId,
      userName: envelope.userId,
      email: "",
      dbBinding: "DATABASE_URL",
    };

    if (isDlq) {
      await withTenantDb(env, baseTenant, async (sql) => {
        await sql`
          INSERT INTO events (org_id, event_id, event_type, user_id, payload_json, delivery_status)
          VALUES (${envelope.orgId}, ${event.event_id}, ${event.event_type}, ${event.user_id}, ${JSON.stringify(event.data)}::JSONB, 'dlq_failed')
          ON CONFLICT (org_id, event_id) DO NOTHING;
        `;
      });
      msg.ack();
      continue;
    }

    // Re-check caller membership in D1 (Authority at run time)
    const verifiedTenant = await resolveTenantContext(env, {
      userId: envelope.userId,
      orgId: envelope.orgId,
      email: "",
      name: "",
    });
    if (!verifiedTenant) {
      msg.ack();
      continue;
    }
    const tenant = verifiedTenant;

    // Re-check company subscription status at run time (Step 20: mid-run cancellation stops queued work)
    const subscriptionCancelled = await withTenantDb(env, tenant, async (sql) => {
      const rows = (await sql`
        SELECT status FROM company_subscriptions WHERE org_id = ${tenant.orgId} LIMIT 1;
      `) as Array<{ status?: string }>;
      return rows[0]?.status === "cancelled";
    });
    if (subscriptionCancelled) {
      msg.ack();
      continue;
    }

    // Deduplicate in UserState DO if bound
    if (env.USER_STATE) {
      const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(tenant, "user")));
      const isNew = await stub.recordEventDeliveryIfNew(event.event_id);
      if (!isNew) {
        msg.ack();
        continue;
      }
    }

    // Idempotent insert into `events` + mark `event_outbox` published
    const inserted = await withTenantDb(env, tenant, async (sql) => {
      const rows = (await sql`
        INSERT INTO events (org_id, event_id, event_type, user_id, payload_json, delivery_status)
        VALUES (${tenant.orgId}, ${event.event_id}, ${event.event_type}, ${event.user_id}, ${JSON.stringify(event.data)}::JSONB, 'delivered')
        ON CONFLICT (org_id, event_id) DO NOTHING
        RETURNING event_id;
      `) as Array<{ event_id: string }>;

      await sql`
        UPDATE event_outbox
        SET published = TRUE, published_at = COALESCE(published_at, NOW())
        WHERE org_id = ${tenant.orgId} AND event_id = ${event.event_id};
      `;

      return rows.length > 0;
    });

    if (!inserted) {
      msg.ack();
      continue;
    }

    // Deliver to user's matching webhook subscriptions (only within same orgId)
    if (env.USER_STATE) {
      const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(tenant, "user")));
      const subs = await stub.getEventSubscriptions();
      for (const sub of subs) {
        if (sub.orgId !== tenant.orgId) continue;
        if (!sub.eventTypes.includes(event.event_type)) continue;
        if (sub.deliveryMode === "webhook" && sub.webhookUrl) {
          const check = validateWebhookUrl(sub.webhookUrl);
          if (!check.ok) continue;
          const res = await fetch(check.url, {
            method: "POST",
            redirect: "error",
            headers: {
              "Content-Type": "application/json",
              "X-Stockroom-Event-Id": event.event_id,
              "X-Stockroom-Event-Type": event.event_type,
              "X-Stockroom-Org-Id": tenant.orgId,
            },
            body: JSON.stringify(event),
          });
          if (!res.ok) {
            throw new Error(`Webhook delivery failed with HTTP ${res.status}`);
          }
        }
      }
    }

    msg.ack();
  }
}

/**
 * Handle standard MCP Events extension JSON-RPC methods:
 * `events/subscribe`, `events/unsubscribe`, `events/poll`, `events/list`.
 */
export async function handleEventsExtensionRpc(
  body: { id?: unknown; method?: string; params?: Record<string, unknown> },
  env: EventsEnv,
  tenant: TenantContext,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  const method = body?.method;
  if (!method || !method.startsWith("events/")) return null;

  const jsonRpc = (resultOrErr: { result?: unknown; error?: { code: number; message: string } }) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, ...resultOrErr }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  if (!env.USER_STATE && (method === "events/subscribe" || method === "events/unsubscribe")) {
    return jsonRpc({ error: { code: -32000, message: "USER_STATE Durable Object binding is not configured." } });
  }

  if (method === "events/subscribe") {
    const rawTypes = Array.isArray(body.params?.eventTypes)
      ? (body.params!.eventTypes as string[])
      : ["order.created", "sales.threshold_reached"];
    const validTypes = rawTypes.filter(
      (t): t is BusinessEventType => t === "order.created" || t === "sales.threshold_reached"
    );
    if (validTypes.length === 0) {
      return jsonRpc({ error: { code: -32602, message: "Provide valid eventTypes (order.created, sales.threshold_reached)." } });
    }

    const deliveryMode = (body.params?.deliveryMode as "poll" | "push" | "webhook") || "poll";
    const webhookUrl = typeof body.params?.webhookUrl === "string" ? body.params.webhookUrl : undefined;
    if (deliveryMode === "webhook") {
      const check = validateWebhookUrl(webhookUrl || "");
      if (!check.ok) {
        return jsonRpc({ error: { code: -32602, message: check.error } });
      }
    }

    const stub = env.USER_STATE!.get(env.USER_STATE!.idFromName(tenantObjectName(tenant, "user")));
    const subscription = await stub.subscribeEvents({
      orgId: tenant.orgId,
      userId: tenant.userId,
      eventTypes: validTypes,
      deliveryMode,
      ...(webhookUrl ? { webhookUrl } : {}),
    });
    return jsonRpc({ result: { subscription } });
  }

  if (method === "events/unsubscribe") {
    const subId = typeof body.params?.subscriptionId === "string" ? body.params.subscriptionId : undefined;
    const stub = env.USER_STATE!.get(env.USER_STATE!.idFromName(tenantObjectName(tenant, "user")));
    const removed = await stub.unsubscribeEvents(subId);
    return jsonRpc({ result: { removed } });
  }

  if (method === "events/poll" || method === "events/list") {
    const limit = typeof body.params?.limit === "number" ? Math.min(50, Math.max(1, body.params.limit)) : 20;
    const eventType =
      body.params?.eventType === "order.created" || body.params?.eventType === "sales.threshold_reached"
        ? body.params.eventType
        : undefined;
    const res = await listRecentEventsForTenant(env, tenant, limit, eventType);
    return jsonRpc({ result: res });
  }

  return jsonRpc({ error: { code: -32601, message: `Method ${method} not found` } });
}
